/**
 * Agent Runtime — the main agent loop.
 * LLM call → parse tool calls → execute (with guardrails) → loop → final response
 */
import { randomUUID } from "node:crypto";
import {
  startsTurn,
  currentTurnStartIndex,
  MID_TURN_SOURCE_METADATA,
  MID_TURN_USER_MESSAGE_METADATA,
  STEERING_METADATA,
  STEERING_PREFIX,
} from "./turn-boundary.js";
import { extractArtifactsFromMetadata, isScreenshot } from "./artifact-metadata.js";
// The system's one definition of "substantive output" — shared with the mid-stream burn
// shape so a salvaged partial and a burn verdict cannot disagree about what counts as prose.
import { MIN_SUBSTANTIVE_OUTPUT_CHARS } from "./progress-verifier.js";
import { unattendedInputCallback } from "../tools/ask-user.js";
import { runArtifactVerificationGate, buildFailureCaveat, buildUnverifiableCaveat } from "./artifact-verification-gate.js";
import { applyActiveModelPreset, createChatProvider, getChatProvider, getChatProviderForTier, getChatProviderWithOverride, tierModelDefaults } from "../providers/index.js";
import { DeadlineAbort, salvageToolCallArguments } from "../providers/lmstudio.js";
import type { ChatProvider, LLMMessage, LLMResponse, StreamChunk } from "../providers/lmstudio.js";
import { assembleTurnSystemMessages, buildDirectiveAgentPrompt, durableFactsOf, turnIsStillDiscovering } from "./turn-system-prompt.js";
import { markOrchestratorActivity, markOrchestratorIdle } from "./cache-warmer.js";
import { turnRole } from "./turn-role.js";
import { intentShadowTurnEnded, intentShadowTurnStarted, type IntentShadowHandle } from "./intent-shadow.js";
import { filterForcedOrchestrationTools } from "./forced-orchestration-tools.js";
import { getToolsAsLLMDefs, executeTool, normalizeToolCall, autoApprovingCallback, type ApprovalCallback, type SwarmState, type ToolContext } from "../tools/registry.js";
import { failedCallText } from "../tools/result-shaping.js";
import { isToolAllowed, requiresApproval } from "../guardrails/tool-tiers.js";
import { loadTurnPlan, clearTurnPlanForSession, decidePlanContinuation, renderPlanContinuationDirective } from "./turn-plan.js";
import { runQaDeliveryLoop, parseQaVerdict, resolveQaVerdictStatus, qaRequiresEvidence, buildQaImproveInstruction, buildQaVerdictInstruction, QA_VERDICT_SYSTEM_PROMPT, buildQaContestBlock, buildQaContestInstruction, parseQaContestReply, locateQaContestQuotes, QA_CONTEST_SYSTEM_PROMPT, type QaContestOutcome, type QaContestResult, type QaVerdict, type QaVerdictStatus } from "./qa-delivery-loop.js";
import { formatQaSourceBlock, quotableQaSource } from "./qa-source-block.js";
import { formatQaTurnRecord } from "./qa-turn-record.js";
import { addedByPerson, type TurnUserWords, typedByPerson, userWordsLines } from "./delegation-user-words.js";
import {
  buildDeliverableConsistencyCheckMessages,
  buildDeliverableConsistencyRepairInstruction,
  DELIVERABLE_CONSISTENCY_CRITERION,
} from "./deliverable-consistency.js";
import { scanOutput } from "../guardrails/output.js";
import { checkRateLimit } from "../guardrails/rate-limiter.js";
import { toolActsOutside } from "../guardrails/consent-check.js";
import { isWantedDifferently } from "../guardrails/spoken-approval.js";
import { logAudit } from "../audit/logger.js";
import { addFigureKeys, figuresNotIn } from "./figure-provenance.js";
import { getConfig } from "../config/loader.js";
import {
  runWithEffortContext,
  resolveEffortProfile,
  currentEffortProfile,
  effectiveOrchestration,
  effectiveOrchestratorMaxToolIterations,
  currentEffortTier,
} from "../runtime/effort-context.js";
import { runWithRequestContext, runWithCallAttribution, currentRequestContext } from "../runtime/request-context.js";
import { bindRequestUserInput, HUMAN_WAIT_RECHECK_MS, trackHumanWaits } from "./user-input-broker.js";
import { TRIAGE_PROMPT_VERSION, runTriage, type TriageOutcome } from "./triage.js";
import { resolveRoutingTierProvider } from "./routing-tier-provider.js";
import { checkPreviousTurnCorrection } from "./user-correction.js";
import {
  classifyTurnProgress,
  buildTurnOversightPrompt,
  parseTurnOversightVerdict,
  TURN_OVERSIGHT_CHECK_INTERVAL_MS,
  type TurnProgressSample,
} from "./turn-oversight.js";
import { countLoopedPartials } from "./delegation-loop-notes.js";
import { childLogger } from "../logger.js";
import type { AgentSession, SessionHistoryMessage } from "./session.js";
import { classifyToolIntervention } from "./interventions.js";
import { getMainAssistantToolNames, getLoadableDirectMainToolNames, type MainAssistantToolMode } from "./default-tools.js";
import {
  DELEGATION_WAIT_TOOL_NAMES,
  toolCallContribution,
  toolResultContribution,
  nestedCallContribution,
  readNestedToolCalls,
  retrievedKnowledgeBaseContent,
  knowledgeBaseSourceUrls,
  isRetrievalEvidenceResult,
  STATE_DEPENDENT_TOOL_NAMES,
} from "./turn-tool-contribution.js";
import { agentPermitted, mayDelegateTo } from "../tools/delegation-limits.js";
import { CALCULATION_RETURNED_DIRECTIVE } from "./calculator.js";
import { buildCalculationDelegation, CALCULATION_CALL_ID_PREFIX, calculationServiceConnected, CALCULATOR_AGENT, calculatorDelivered, judgeCalculatedDraft, ledgerOfTurn, resultsOfTurn, withEstimatedNote, withMissingCalculationNote, withUncalculatedNote } from "./calculation-guard.js";
import { calculationRunner, recheckFigures, standsIn, type PlacedFigure, type RecheckOutcome } from "./calculation-recheck.js";
import { buildDirectiveDelegationContext, delegationRanAgent, delegationRanOnlyAgent, isDelegationToAgent, nameDirectedAgentOnDelegation, nestedCallRanAgent } from "./directive-agent.js";
import { remainingWorkflowStepAgents, renderWorkflowStepContinuationDirective, renderWorkflowStepStartDirective, workflowStepAgentsReturnedBy, WORKFLOW_STEP_DISCOVERY_TOOL_NAMES } from "./workflow-step-pipeline.js";
import { longRunningGenerationManager } from "./long-running-generation.js";
import { turnDocumentEvidence } from "./turn-document-evidence.js";
import { recordUnconsumedSteering, turnSteeringManager, type SteeringMessage } from "./turn-steering.js";
import { beginTurnFanOuts, endTurnFanOuts } from "./steering-checkpoint.js";
import { followSteeringInterrupt, runWithSteeringInterrupt } from "./steering-interrupt.js";
import { registerSessionAbortController, deregisterSessionAbortController } from "./warden.js";
import { consumePendingSessionCancel } from "../swarm/control.js";
import { artifactFileLooksTruncated, runSubAgent } from "./sub-agent.js";
import { collectJudgeableArtifactRefs, runQaToolJudgeCheck, type QaJudgeArtifactRef } from "./qa-tool-judge.js";
import { probeArtifacts } from "./artifact-probes.js";
import { collectSessionArtifactPaths, filesNamedAndWrittenSince, repairArtifactPathReferences, workspaceFileExists, type ArtifactPathRepair } from "./artifact-path-repair.js";
import { filesWrittenIn } from "./artifact-writers.js";
import { listEvidenceClaims, sweepEvidenceConflicts } from "../swarm/evidence-ledger.js";
import { deriveSharedSessionId } from "../tools/memory.js";
import { join } from "node:path";
import {
  runCorrectiveBuild as runCorrectiveBuildImpl,
  runCorrectiveReroute as runCorrectiveRerouteImpl,
  type CorrectiveBuildOptions,
  type CorrectiveContext,
} from "./turn-corrective.js";
// Tool-output post-processing sub-phase of the main loop's per-tool-call body
// (god-file seam): secret redaction → prompt-injection screen → moderation → sig
// cache → callbacks → model-visible framing → append. Carries no loop control.
import { postProcessToolResult, type ToolResultPostProcessContext } from "./turn-tool-execution.js";
import { turnDeclinedFiles, unwrittenFilesBanner, unwrittenFilesClaimed } from "./unwritten-file-claims.js";
import { turnElsewhere } from "./work-elsewhere.js";
import { turnWorkedElsewhere } from "./turn-change-request.js";
import { beginFactTurn } from "../swarm/memory.js";
import {
  buildDynamicTurnGuidance,
  hasSubstantialInlineTechnicalContent,
} from "./intent-classifier.js";
import { buildEffectiveResearchSubject } from "./source-sensitive-delegation.js";
import { looksLikeDegenerateRepetition, collapseRepeatedMarkdownSections, looksLikeDegenerateLineRepetition, collapseRepeatedLines } from "./text-dedup.js";
import {
  classifyDeliverableIntent,
  looksLikeInlinedAppDocument,
  namesAFile,
} from "./deliverable-intent.js";

// Re-export the deliverable-intent module so existing imports from runtime.js
// (tests, tools) keep working after the god-file extraction.
export {
  looksLikeArtifactCreationRequest,
  selectAutoBuildBuilderAgent,
  shouldSuppressRelayForUnbuiltApp,
  looksLikeComposedGuideRequest,
  looksLikeArtifactMutationRequest,
  claimsArtifactWrittenButUnproduced,
  looksLikeFabricatedToolDeliveryLink,
  looksLikeInlinedArtifactFabrication,
  looksLikeInlinedAppDocument,
  extractInlineHtmlDocument,
  looksLikeCompleteHtmlDocument,
  stripLargeCodeFences,
  classifyDeliverableIntent,
  type DeliverableIntent,
} from "./deliverable-intent.js";

// Foundational leaf utilities (god-file seam): small PURE shared helpers moved to
// ./runtime-utils.ts so the runtime.ts ↔ evidence-recovery.ts import cycle is broken.
// runtime-utils.ts imports ONLY leaf modules (types, container-failure); it never
// imports from this file or any runtime-cluster module.
import {
  stableSerialize,
  looksLikeRegurgitatedPriorAnswer,
  looksLikeOrchestrationOnlyEvidence,
} from "./runtime-utils.js";

// Re-export the runtime-utils helpers that external consumers (tests) import from
// runtime.js, so those imports keep working unchanged after the extraction.
export { looksLikeRegurgitatedPriorAnswer } from "./runtime-utils.js";

// Model-visible tool-result framing (god-file seam): buildModelVisibleToolResult
// rewrites raw tool/sub-agent output into the canonical "Delegated result …" frame,
// plus the small pure text helpers it needs. classifyPostOrchestrationDisposition
// (which stays here) uses looksLikeDelegatedFailureEvidence from this module.
import {
  buildModelVisibleToolResult,
  isExplicitDelegationSuccess,
  delegationCarriesOwnEvidence,
  looksLikeDelegatedFailureEvidence,
  looksLikeStructuralDelegationFailure,
  retrievalEvidenceTurnBudget,
  type RetrievalEvidenceTally,
} from "./tool-result-format.js";

// Re-export the originally-exported buildModelVisibleToolResult so existing imports
// from runtime.js (runtime-delegation-loop.test.ts, runtime-guidance.test.ts) keep working.
export { buildModelVisibleToolResult } from "./tool-result-format.js";
import { frameOutsideResult } from "../guardrails/untrusted-content.js";
import { carriesNoFileNote, executionRecordLine, noExecutionCompleted, readExecutionRecord, readMaskedRuns, stripDelegatedRunRecord, unbackedFiguresMasked } from "./delegated-run-record.js";
import { spokenTurnGuidance } from "./spoken-turn.js";
import { auditedMetadata, besideStage, shortestAnswer, stageAnswerGuidance, STAGE_TOOL, stageToolFirst, withoutWritten } from "./stage.js";
import { IN_REPLY_LANGUAGE, buildReplyLanguageRule, buildTurnReplyLanguageInstruction, defaultReplyLanguage, detectTurnUserLanguage, isFirstUserTurn, localizedFixedText } from "./reply-language.js";
import { createTurnProgressReporter, followPersonWaits, modelPhraser, progressBridgeTargets, type TurnProgressFacts, type TurnProgressReporter } from "./turn-progress.js";
import { agentNameIsCoordinator } from "./coordinator-agents.js";
import { TURN_STATUS } from "./turn-status-text.js";
import { executeVisibleTool } from "./visible-tool.js";

// Turn-preparation phases + the blocked() early-exit builder (god-file seam): the
// pre-loop setup phases of _runTurn and the shared blocked() TurnOutput builder live
// in ./turn-prepare.ts now. They thread state explicitly and depend on no main-loop
// closure; runtime.ts imports them back (one-directional edge, no cycle).
import {
  blocked,
  prepareLegacySession,
  prepareRateLimit,
  prepareCostBudget,
  prepareInputGuardrails,
  recordUserTurnMessage,
  prepareReceptionistFastLane,
  prepareDocumentRag,
} from "./turn-prepare.js";

// Terminal user-facing response sanitize/rewrite cluster (god-file seam): pure
// detectors that decide whether a turn's final text needs sanitizing, resynthesis,
// or terminal rewriting, plus recovery-evidence fallback inspectors. The three
// functions that need runtime singletons (rewriteTerminalResponseIfNeeded,
// finalizeUserFacingAssistantResponse, resolveEmptyAssistantResponseFallback) stay
// in this file.
import {
  sanitizeUserFacingAssistantResponse,
  EMPTY_ASSISTANT_RESPONSE_FALLBACK,
  looksLikeGenericNoUsableReply,
  shouldResynthesizeUserFacingResponse,
  looksLikeContinuationPromise,
  looksLikeMaintenanceExecutionPromise,
  shouldRewriteTerminalResponse,
  hasRecentUnresolvedDelegatedAction,
  hasRecentWorkflowAuthoringMaintenanceContext,
  isForcedSynthesisSystemMessage,
  hasRecentForcedSynthesisNudge,
  findRecentJunkDelegationResult,
  findRecentFailedDelegation,
} from "./response-finalization.js";
import { isExecutionChatterOnly } from "./sanitize-response.js";

// Required-research fallback routing + search-agents-no-match cluster (god-file
// seam): pure routing helpers that push a stalled source-sensitive turn into a
// research delegation, build the canonical fallback route/prompt, and enforce it.
import {
  extractAgentRoutingSuggestionFromMetadata,
  searchAgentsReturnedNoMatch,
  buildRequiredResearchFallbackRoute,
  buildSearchAgentsNoMatchFallbackPrompt,
  enforceRequiredResearchFallbackRouteOnToolCall,
  isExplicitAgentCatalogRequest,
  type RequiredResearchFallbackRoute,
} from "./research-fallback-routing.js";

// Re-export the originally-exported research-fallback route builder so existing
// imports from runtime.js (research-fallback-route-scoped.test.ts) keep working.
export { buildRequiredResearchFallbackRoute } from "./research-fallback-routing.js";

// Pure raw-evidence/shared-facts dump detectors + formatters (god-file seam).
import {
  looksLikeRawSharedFactsDump,
  looksLikeRawWorkspaceToolDump,
  looksLikeRawToolEvidenceDump,
  stripDelegateRelayFrame,
} from "./runtime-evidence-dump.js";

// Re-export the originally-exported detectors so existing imports from runtime.js
// (tests, tools) keep working after the extraction.
export {
  isJunkEvidenceValue,
  looksLikeRawSharedFactsDump,
  looksLikeRawWorkspaceToolDump,
  looksLikeRawToolEvidenceDump,
  stripLeadingDelegateLabelEcho,
} from "./runtime-evidence-dump.js";

// Pure honesty / source-caveat / synthesis-directive text helpers (god-file seam).
import {
  buildSynthesisRequiredDirective,
  buildUnobservedRunsNote,
  looksLikeUnsourcedSpecificClaims,
  prependTurnIncompleteCaveat,
  suppliedSpecificsText,
} from "./citation-honesty.js";
// Semantic tier of the ungrounded-answer guard (catches prose/named-entity fabrication the
// structural counter above is blind to). Pure builder + parser; the provider call lives inline.
import {
  buildUngroundedClaimJudgeMessages,
  buildSourceSensitiveQuestionJudgeMessages,
  JUDGE_ANSWER_TOKEN_RE,
  parseUngroundedClaimVerdict,
  UNGROUNDED_JUDGE_MIN_CHARS,
} from "./ungrounded-claim-judge.js";
import { conversationBefore, draftSources, givenBefore } from "./draft-sources.js";
import { repeatWasAskedFor } from "./repeated-answer-judge.js";

// Re-export the originally-exported honesty helpers so existing imports from
// runtime.js (tests, tools) keep working after the extraction.
export {
  buildSynthesisRequiredDirective,
  prependUnverifiedSourceCaveat,
  answerPresentsSourceCitations,
  stripFabricatedCitations,
} from "./citation-honesty.js";

// Terminal honesty/guard blocks that fire on the assembled finalResponse (god-file seam).
import { answerReferencedFileExists, applyTerminalResponseGuards, type TerminalGuardContext } from "./turn-finalize-guards.js";
// Clean-success terminal tail (god-file seam).
import { earlyReturnTeaches, finalizeSuccessfulTurn, recordTurnLearning } from "./turn-success-finalize.js";
import { buildTurnQualityScorecard, createTurnQualitySignals, type ArtifactProbeStatus } from "./turn-scorecard.js";
// Turn-setup spans lifted out of runTurnImpl (god-file seam).
import { primeRoutingEnglish } from "./routing-english.js";
import { catalogSearchText, lookupTrajectoryInjection, computeTurnEnforcementSignals, prefetchRoutedToDeliverableEmitter, startDiscoveryPrefetch, startProduceIntentRead, turnEvidenceRequirement, type ProduceIntentReadOutcome } from "./turn-setup.js";

// D5 delegation-wait budget math (shared with the gateway hard-timeout layer; kept out of this
// heavily-mocked module so gateway/rpc.ts can import it without going through runtime.js).
import { DELEGATION_WAIT_CEILING_MS, extendDeadlineForDelegationWait } from "./delegation-budget.js";
import { DEADLINE_LIVENESS_RECHECK_MS } from "./sub-agent-turn-budget.js";

// Pure response/tool-call collapsing + delegation arg helpers (god-file seam).
import {
  deriveDelegationTaskFromArgs,
  getPerTurnToolCallLimit,
  giveBackRejectedCall,
  buildDelegationLoopResponse,
  collapseDuplicateToolCallsInResponse,
  collapseExcessDirectDelegationsInResponse,
  collapseMixedOrchestrationLaunchersInResponse,
  collapseMixedDiscoveryAndOrchestrationToolsInResponse,
  buildRepeatedOutputFingerprint,
  PERSISTED_SWARM_STATE_TOOL_NAMES,
  AGENT_DISCOVERY_TOOL_NAMES,
} from "./delegation-response-collapse.js";

// Re-export the originally-exported delegation-arg + response-collapse helpers so
// existing imports from runtime.js (tests, tools) keep working after the extraction.
export {
  deriveDelegationTaskFromArgs,
  getPerTurnToolCallLimit,
  buildDelegationLoopResponse,
  buildRepeatedOutputFingerprint,
} from "./delegation-response-collapse.js";

// Single-deliverable relay shortcut + meta-preamble strip + truncated-code detector
// (god-file seam). The functions still called here are imported; the originally-exported
// ones are re-exported so existing imports from runtime.js (tests) keep working.
import {
  extractSingleRelayableDeliverable,
} from "./deliverable-relay.js";

export {
  stripLeadingReasoningPreamble,
  looksLikeTruncatedCodeDeliverable,
  extractSingleRelayableDeliverable,
} from "./deliverable-relay.js";

// Prior-evidence reuse-don't-re-research nudges (god-file seam). The functions still
// called here are imported; the originally-exported ones are re-exported so existing
// imports from runtime.js (tests) keep working.
import {
  shouldReusePriorDelegateEvidenceForSourceFollowUp,
  buildPriorEvidenceFollowUpPrompt,
  shouldNudgeSessionEvidenceReuse,
  buildSessionEvidenceReuseNudge,
} from "./evidence-reuse-nudge.js";

export {
  shouldNudgeSessionEvidenceReuse,
  buildSessionEvidenceReuseNudge,
} from "./evidence-reuse-nudge.js";

// Workflow-catalog + approved-run routing cluster (god-file seam): catalog
// signal detection / guidance / execution-enforcement prompts and the
// approved-RUN_CANDIDATE follow-up detector all live in their own module now.
import {
  detectWorkflowCatalogSignal,
  buildWorkflowCatalogGuidance,
  isWorkflowCatalogToolName,
  extractWorkflowCatalogMatchesFromMetadata,
  mergeWorkflowCatalogMatches,
  shouldRequireWorkflowExecutionAfterSearch,
  formatWorkflowExecutionPromptFromSearch,
  isWorkflowNameResolutionFailureMessage,
  formatWorkflowExecutionCorrectionPromptFromSearch,
  detectApprovedRunCandidateFollowUp,
  buildApprovedRunCandidateGuidance,
  isApprovedRunCandidateToolCall,
  type WorkflowCatalogMatch,
} from "./workflow-catalog-routing.js";

// Re-export the originally-exported workflow helper + the test-only internals
// object so existing imports from runtime.js (tests) keep working unchanged.
export { shouldRequireWorkflowExecutionAfterSearch, __workflowCatalog } from "./workflow-catalog-routing.js";

// Source-sensitive enforcement cluster (god-file seam): rewrites outgoing
// delegation tool calls on a source-sensitive turn into the verified-evidence-first
// frame while honoring coordinator/builder choices.
import {
  enforceSourceSensitiveOriginalRequestOnToolCall,
  extractPriorTurnContext,
} from "./source-sensitive-enforcement.js";

// Re-export the originally-exported source-sensitive enforcement helpers so
// existing imports from runtime.js (tests) keep working after the extraction.
export {
  enforceSourceSensitiveOriginalRequestOnToolCall,
  ephemeralAgentSpecLacksWebTools,
  hasRecentSourceSensitivePartialDelegation,
} from "./source-sensitive-enforcement.js";

// Interrupted/partial delegation evidence-recovery cluster (god-file seam):
// recovers usable evidence from an interrupted sub-agent's surfaced output and
// finds the richest recent delegate/workflow result to use as a synthesis backstop.
import {
  EVIDENCE_SECTION_RE,
  looksLikeInterruptedDelegationWithoutUsableEvidence,
  measureEvidenceCoverage,
  findRecentDelegateEvidence,
} from "./interrupted-delegation-evidence.js";

// Turn metrics & prompt-sizing cluster (god-file seam): pure, non-loop helpers that
// measure prompt size, perform last-resort base-prompt compaction, and assemble the
// TurnPerformanceMetrics record. The per-stage phase-timing AsyncLocalStorage lives
// there too (runtime.ts wraps each turn in runWithPhaseTimings()).
import {
  runWithPhaseTimings,
  buildTurnPerformanceMetrics,
  timedPhase,
  timedQaModelCall,
} from "./turn-metrics.js";

// Re-export the originally-exported metrics symbols so existing imports from
// runtime.js (compactBasePromptUnderPressure test; TurnPerformanceMetrics type used
// by scene-worker.ts + jobs.ts) keep working after the extraction.
export { compactBasePromptUnderPressure } from "./turn-metrics.js";
export type { TurnPerformanceMetrics } from "./turn-metrics.js";

// Turn-failure & never-empty-output cluster (god-file seam): pure, non-loop helpers
// that classify a turn failure, render its marker text, persist a failure record,
// and enforce the never-empty-response invariant on the runTurn boundary.
import {
  classifyTurnFailure,
  recordTurnFailure,
  finalizeTurnOutput,
} from "./turn-failure.js";

// Re-export the originally-exported turn-failure helpers so existing imports from
// runtime.js (runtime-turn-failure.test.ts, runtime-finalize.test.ts) keep working.
export {
  classifyTurnFailure,
  turnFailureMarkerText,
  recordTurnFailure,
  finalizeTurnOutput,
  type TurnFailureKind,
} from "./turn-failure.js";

const log = childLogger("agent:runtime");

// Iteration counts never separated a healthy run from a stuck one — the reference build
// (run 3959f3ac) used 13 of its 14 while the two pathologies beside it used 1 and 0 — so a
// tight ceiling only ever cut the run that was working. Relaxed; the progress supervisor,
// which watches what a run PRODUCES, is what stops one that is not.
const DEFAULT_MAX_TOOL_ITERATIONS = 40;
const MAX_LENGTH_CONTINUATION_ATTEMPTS = 2;
/**
 * A FORCED TOOL CALL IS A DISPATCH, NOT A DELIBERATION.
 *
 * Audit log turn 2, 10 Sept, "wie wird das wetter morgen?": the forced iteration (tool_choice
 * "required", 10 orchestration tools, the orchestrator's thinking ON) reasoned for 8,000 tokens,
 * finished with reason "length" and ZERO tool calls — 150.0 s of a 208 s turn. 41c8178 refuses
 * to continue such a call (forced_tool_call_burned_budget), so the burn itself is what remains.
 * The call only has to name an agent and a task. Thinking-off makes the burn rarer but does not
 * remove it: on a prompt the model wants to answer itself, 9 of 12 forced calls came with thinking
 * off and 1 of 12 with it on, and every miss ran to the ceiling (2026-10-08). What holds there is
 * the prefilled tool call at the call site (ModelConfig.toolCallPrefill), which the turn asks for
 * on its --agent and build calls only (forcedCallPrefill in the iteration loop). The
 * ceiling bounds a runaway that gets past them: the largest forced-call arguments observed are a
 * record_plan with steps + acceptance criteria ≈1,200 tokens and a coordinator task ≈500 chars,
 * so 4,000 clears them and caps a runaway at ~2 min at the measured 34.5 tok/s instead of the
 * 150 s above.
 *
 * NOT ON THE PLAN CALL. The burn above was the DISPATCH iteration. But
 * filterForcedOrchestrationTools offers record_plan exactly while no plan exists, so the FIRST
 * forced iteration of an orchestration turn is the call that writes the plan — steps and
 * acceptance criteria, the one piece of real deliberation the turn does, measured at 13.1 s with
 * thinking ON and a plan at the end of it. Silencing that call is not the same trade, so the
 * controls are applied only once `forcedPlanState.planRecorded` is true; the token ceiling
 * applies to both (it was sized to clear a record_plan in the first place).
 *
 * WHERE "THINKING OFF" IS A PROMPT LINE, NOT A FLAG, it has a price. The off-switch was measured
 * on a qwen whose template takes enable_thinking and changes only the prompt's end. Qwen4, in use
 * here since 2026-12-04, writes the level into the prompt's first line, and for gpt-oss this
 * provider prepends a `Reasoning: <effort>` system message (lmstudio.ts withReasoningSystemLine,
 * with "none" folded up to "low"). There this one call finds nothing of the prompt it already
 * sent, nor of what was read ahead (agent/cache-warmer.ts): 16-20 s of reading for the 17,000 to
 * 18,000 tokens of a fresh turn. Still less than the burn it prevents.
 */
const FORCED_TOOL_CALL_CONTROLS = { enableThinking: false, reasoningEffort: "none" } as const;
const FORCED_TOOL_CALL_MAX_TOKENS = 4000;
// The public turn input/output shapes (RunTurnOptions, TurnOutput) were extracted
// to the leaf module ./turn-types.ts (god-file seam) so the turn-preparation
// helpers can depend on them without importing runtime.js. Re-exported here so
// every external `import { TurnOutput } from ".../runtime.js"` keeps working.
import type { RunTurnOptions, TurnOutput } from "./turn-types.js";
import { decideWithReadout } from "../decisions/incumbent-readout.js";
import { layaConfigured } from "../decisions/laya-client.js";
import { SOURCE_SENSITIVE, UNGROUNDED_DRAFT } from "../decisions/points.js";
export type { RunTurnOptions, TurnOutput } from "./turn-types.js";

// Shared-facts / evidence / recovery-backstop cluster moved to ./evidence-recovery.ts
// (god-file seam). The functions runtime.ts still calls internally are imported below;
// the originally-exported ones are re-exported so existing imports from runtime.js
// (tests, tools) keep working unchanged.
// The continuation stitch is shared with the sub-agent loop (agent/answer-continuation.ts).
import { appendNonDuplicatedContinuation } from "./answer-continuation.js";
import {
  formatSharedFactsForFinalSynthesis,
  sharedFindingsByTurn,
  getSharedFactsEvidenceForFinalSynthesis,
  formatRecoveryEvidenceForFinalUser,
  buildResearchGatheredFallback,
  formatSourceSensitiveEvidenceBackstop,
  looksLikeWeakRecoveryEvidence,
  chooseBetterRecoveryEvidence,
} from "./evidence-recovery.js";

export {
  getSharedFactsEvidenceForFinalSynthesis,
  formatSourceSensitiveEvidenceBackstop,
  answerNeedsEvidenceAnchoringRepair,
  chooseBetterRecoveryEvidence,
} from "./evidence-recovery.js";

// Deliverable-intent classifiers + answer-side honesty detectors moved to
// ./deliverable-intent.ts (god-file seam). Re-exported below so existing imports
// from runtime.js (tests, tools) keep working unchanged.


// Source-sensitive evidence anchoring (sourceSensitiveEvidenceTokens,
// looksEvidenceAnchored, extractSpecTokensFromDraft, isClaimNegatedIn,
// NEGATION_MARKERS) was extracted to ./evidence-anchoring.ts (first god-file
// decomposition seam). looksEvidenceAnchored is imported at the top.

// Source-sensitive enforcement cluster (defaultResearchFallbackAgentsFor,
// withDefaultResearchFallbackAgents, hasRecentSourceSensitivePartialDelegation,
// hasRecentSparseSourceSensitiveMemoryReuse, extractPriorTurnContext,
// ephemeralAgentSpecLacksWebTools, sourceSensitiveSliceKeepsOwnTask,
// enforceSourceSensitiveOriginalRequestOnToolCall) was extracted to
// ./source-sensitive-enforcement.ts (god-file seam). The functions still called
// here are imported at the top; the originally-exported ones are re-exported there.

const __swarmStateContinuity = {
  loadPreviousTurnSwarmTasks,
  buildPersistableSwarmTaskDelta,
};

export { __swarmStateContinuity };

async function rewriteTerminalResponseIfNeeded(
  response: string,
  toolIterations: number,
  session: AgentSession,
  provider: ChatProvider,
  signal: AbortSignal,
): Promise<string> {
  if (!shouldRewriteTerminalResponse(response, toolIterations)) {
    return response;
  }

  const rewritten = await forceSynthesis(
    session,
    provider,
    signal,
    "Write the final user-facing answer for this turn now. This turn is ending. Do NOT promise that you will do another tool call, delegation, orchestration step, or investigation next. Do NOT say 'I will now', 'next orchestration', or similar future-action phrasing unless that action already happened. Do NOT turn a proposed next step into a completed action: phrases in delegated evidence like 'I will now attempt...' or 'the next step...' are not proof that the action ran, and you must not say a next step 'has been executed' unless this turn includes the completed tool result for that action. Either give the best current answer from the gathered evidence or ask one concise user-facing question if a user decision is required.",
  );

  const cleaned = sanitizeUserFacingAssistantResponse(rewritten ?? "", 0);
  if (!cleaned) return response;
  // When the original is substantive (> 300 chars), only replace it with
  // the rewrite if the rewrite is itself substantive relative to the
  // original.  The common failure mode: delegated-evidence text that
  // incidentally contains "I will …" / "ich werde …" triggers a rewrite
  // call, but forceSynthesis returns a short apology (≤ 100–200 chars)
  // because the model has nothing new to add.  In that situation the
  // original evidence is far more useful than the stub.
  if (response.length > 300 && cleaned.length < Math.max(200, Math.ceil(response.length * 0.25))) {
    return response;
  }
  return cleaned;
}

async function finalizeUserFacingAssistantResponse(
  rawResponse: string,
  toolIterations: number,
  session: AgentSession,
  provider: ChatProvider,
  signal: AbortSignal,
): Promise<string> {
  const cleaned = sanitizeUserFacingAssistantResponse(rawResponse, toolIterations);
  let resolved: string;
  if (!shouldResynthesizeUserFacingResponse(rawResponse, cleaned, toolIterations)) {
    const stableResponse = resolveEmptyAssistantResponseFallback(rawResponse, cleaned, session);
    resolved = await rewriteTerminalResponseIfNeeded(stableResponse, toolIterations, session, provider, signal);
  } else {
    const synthesized = await forceSynthesis(
      session,
      provider,
      signal,
      "You have already executed the necessary tools. Write the final user-facing answer now."
      + ` Synthesize the tool results and [SHARED FINDINGS AVAILABLE] entries into a complete, well-structured answer ${IN_REPLY_LANGUAGE}.`
      + " Do NOT echo raw shared-finding key names (e.g. auto_xxx_yyy) — convert them into readable sentences."
      + " Do NOT narrate searches, fetches, document generation, or tool calls. Never include literal [Tool: ...] traces.",
    );
    if (synthesized) {
      const cleanedSynthesized = sanitizeUserFacingAssistantResponse(synthesized, 0);
      if (cleanedSynthesized) {
        resolved = await rewriteTerminalResponseIfNeeded(cleanedSynthesized, toolIterations, session, provider, signal);
      } else {
        const fallback = resolveEmptyAssistantResponseFallback(rawResponse, cleaned, session);
        resolved = await rewriteTerminalResponseIfNeeded(fallback, toolIterations, session, provider, signal);
      }
    } else {
      const fallback = resolveEmptyAssistantResponseFallback(rawResponse, cleaned, session);
      resolved = await rewriteTerminalResponseIfNeeded(fallback, toolIterations, session, provider, signal);
    }
  }

  return await enforceDelegateCoverage(resolved, toolIterations, session, provider, signal);
}


function resolveEmptyAssistantResponseFallback(
  rawResponse: string,
  cleaned: string,
  session: AgentSession,
): string {
  const stableResponse = cleaned || rawResponse.trim();
  if (stableResponse) return stableResponse;

  const history = session.getHistory();
  if (hasRecentForcedSynthesisNudge(history)) {
    const evidence = findRecentDelegateEvidence(history, { scopeToCurrentTurn: true });
    if (evidence) {
      logAudit(
        "guardrail_flagged",
        {
          type: "empty_response_evidence_backstop",
          evidenceLength: evidence.evidence.length,
          evidenceItems: evidence.itemCount,
        },
        { sessionId: session.id, channel: session.channel, severity: "warn" },
      );
      // Format the evidence before returning — raw shared-fact key dumps
      // (auto_xxx_yyy: "...") and orchestration scaffolding must not reach
      // the user verbatim; formatRecoveryEvidenceForFinalUser renders them
      // into a bilingual partial-answer preamble that is at least readable.
      return formatRecoveryEvidenceForFinalUser(evidence.evidence);
    }
  }

  // Diagnostic fallback: when the model produced no usable text AND the
  // most recent tool result is a failed delegation, the generic "please
  // try again" placeholder is unhelpful — the user gets no signal about
  // WHY their request couldn't be answered.  Surface a short diagnostic
  // that names the failed agent and the failure reason instead, so they
  // can decide whether to retry, rephrase, or ask for a different path.
  // Common case: a containerized sub-agent crashed (Docker daemon down,
  // image missing, OOM) and the model couldn't recover synthesis on its
  // own (typical when the request needed live evidence the user couldn't
  // provide inline).
  const recentFailedDelegation = findRecentFailedDelegation(history);
  if (recentFailedDelegation) {
    logAudit(
      "guardrail_flagged",
      {
        type: "empty_response_failed_delegation_diagnostic",
        agentName: recentFailedDelegation.agentName,
        reason: recentFailedDelegation.reason.slice(0, 200),
      },
      { sessionId: session.id, channel: session.channel, severity: "warn" },
    );
    return recentFailedDelegation.message;
  }

  return EMPTY_ASSISTANT_RESPONSE_FALLBACK;
}

// Interrupted/partial delegation evidence-recovery cluster
// (stripInterruptedSubAgentBoilerplate, stripRecoveredSnippetToolLabel,
// stripDelegationProgressPrefix, collectInterruptedDelegationSnippets,
// extractUsefulInterruptedDelegationEvidence,
// looksLikeInterruptedDelegationWithoutUsableEvidence, measureEvidenceCoverage,
// lastUserMessageIndex, findRecentDelegateEvidence) + the WORKFLOW_TOOL_RESULT_RE /
// EVIDENCE_SECTION_RE constants were extracted to ./interrupted-delegation-evidence.ts
// (god-file seam). The four functions + two regexes still used here are imported at
// the top.

// Single-deliverable relay shortcut + meta-preamble strip + truncated-code detector
// (stripLeadingReasoningPreamble, looksLikeTruncatedCodeDeliverable,
// extractSingleRelayableDeliverable) moved to ./deliverable-relay.ts (god-file seam).
// The functions still called here are imported at the top; the originally-exported ones
// are re-exported there.

// Repetition-collapse helpers live in ./text-dedup.js so the runtime relay/final
// sanitizer AND the sub-agent passthrough share one guard. Re-exported here to keep
// the existing public import surface (tests, callers) stable.
export { looksLikeDegenerateRepetition, collapseRepeatedMarkdownSections, looksLikeDegenerateLineRepetition, collapseRepeatedLines };

// Prior-evidence reuse-don't-re-research nudges
// (shouldReusePriorDelegateEvidenceForSourceFollowUp, buildPriorEvidenceFollowUpPrompt,
// shouldNudgeSessionEvidenceReuse, buildSessionEvidenceReuseNudge) moved to
// ./evidence-reuse-nudge.ts (god-file seam). The functions still called here are imported
// at the top; the originally-exported ones are re-exported there.

/**
 * Decide whether to skip the LLM synthesis call entirely and surface the
 * delegated evidence verbatim.  Fires when either the model has been
 * caught looping on rejected tool calls (`synthesis_required_tool_call_rejected`)
 * or the runtime hit max iterations with substantial evidence already in
 * the transcript.  The threshold deliberately accepts modest evidence
 * payloads — operators repeatedly hit the failure mode where 1-2 KB of
 * tool output exists but the synthesis call returns 50-100 chars of
 * apology, leaving the user with effectively no answer.
 */
/**
 * Terminal finish reasons that indicate the runtime is "giving up" after
 * a tool/orchestration loop — there's no useful work left to do, but we
 * still owe the user the evidence we already have.  Extends beyond the
 * original `synthesis_required_tool_call_rejected` to cover:
 *
 *  - `all_tool_calls_blocked`: model kept retrying tools that hit
 *    per-turn caps — operator-visible 73-char "I can't" replies.
 *  - `max_tool_iterations`: hit the iteration cap; the previous fallback
 *    message ("I've gathered partial results...") is technically truthful
 *    but throws away the partial results.
 */
/**
 * The finish reasons of the two loop brakes that end the tool loop before its iteration cap: one tool
 * in every iteration (the streak brake) and the same set of tools iteration after iteration. Both
 * turns were reported as max_tool_iterations; each set below that holds that reason holds these too,
 * and so do workflow-catalog.ts's give-up set and the dashboard's mirror of these names
 * (packages/web/src/composables/finishReasons.ts).
 */
const LOOP_BRAKE_FINISH_REASONS: readonly string[] = ["tool_streak_across_iterations", "iteration_tool_set_repeat"];

/**
 * A turn that goes on putting things on the stage, past the limit or in a way that cannot be shown. The
 * work is done and only the answer is missing, so this is no giving up: the reasons below would send
 * what a specialist wrote in place of it.
 */
const STAGE_FULL = "stage_full";
const STAGE_FULL_INSTRUCTION =
  "Nothing more can be put on the stage in this turn. Using ONLY the evidence already present in the conversation, write the final answer now. Do NOT invent missing information.";

const EVIDENCE_BACKSTOP_GIVE_UP_REASONS = new Set([
  "synthesis_required_tool_call_rejected",
  "all_tool_calls_blocked",
  "max_tool_iterations",
  ...LOOP_BRAKE_FINISH_REASONS,
  // Warden hard-stop after two consecutive delegation failures: same contract — the
  // runtime is giving up on orchestration, so surface the evidence already gathered
  // (e.g. shared findings) instead of a generic synthesis (audit 0602f246). The model is
  // asked first all the same (SYNTHESIS_FIRST_GIVE_UP_REASONS).
  "delegation_failures_terminal",
]);

/**
 * Give-up reasons whose evidence answers only when the synthesis brings no answer: empty, step
 * narration, or a generic "nothing usable" reply. After the warden stop what was done and what was
 * not is in the failed delegations' results, which the shared findings do not hold; the bypass
 * shipped a mail task's read mails, under a research preamble, as the answer to a signing request
 * (session fe2d1c29).
 */
const SYNTHESIS_FIRST_GIVE_UP_REASONS = new Set(["delegation_failures_terminal"]);

// The forced-iteration tool allowlist and its filter live in ./forced-orchestration-tools.ts
// (moved verbatim) so the prompt-cache warm-keeper can derive the forced heads from the same
// function without importing this module, which imports it. Re-exported: tests and the latency
// probe import it from here.
export { filterForcedOrchestrationTools };

function shouldBypassTerminalSynthesisWithEvidence(
  finishReason: string,
  evidence: { evidence: string; itemCount: number } | null,
): boolean {
  if (!evidence) return false;
  if (!EVIDENCE_BACKSTOP_GIVE_UP_REASONS.has(finishReason)) return false;
  // Threshold: anything materially structured (>= 4 items) OR >= 800 chars
  // is good enough to stand on its own as a backstop answer.  The previous
  // 4000-char / 12-item bar excluded most real-world delegated outputs and
  // forced the runtime through a synthesis path that consistently produced
  // empty / apologetic 50–100 char replies.
  return evidence.itemCount >= 4 || evidence.evidence.length >= 800;
}

/**
 * Catch the post-synthesis case the bypass missed: the synthesis call ran,
 * but came back with a suspiciously short reply while substantial evidence
 * is still sitting in the transcript.  In that situation the answer the
 * user actually wants is the evidence — not whatever 50-100 char fragment
 * the synthesis produced.
 */
function looksLikeUnderpoweredSynthesis(
  synthesized: string | null,
  /** The reply lists the turn's attached files, or names the values of a calculation that could not run. */
  opts: { shortByDesign?: boolean } = {},
): boolean {
  if (synthesized === null) return true;
  const trimmed = synthesized.trim();
  if (trimmed.length === 0) return true;
  // A caption is short, also where it says what could not be found out.
  if (besideStage()) return looksLikeGenericNoUsableReply(trimmed);
  // 300 chars is roughly two paragraphs of substantive text — anything
  // shorter for a turn that did real tool work is almost certainly an
  // apology, an empty acknowledgement, or a refusal.
  if (trimmed.length < 300 && !opts.shortByDesign) return true;
  if (looksLikeGenericNoUsableReply(trimmed)) return true;
  // Refusal / apology shapes that don't carry information.
  if (/^(?:i\s+(?:am\s+)?(?:sorry|unable|can(?:not|'?t)|wasn'?t\s+able)|sorry,\s+i)\b/i.test(trimmed)
    && trimmed.length < 600) {
    return true;
  }
  return false;
}

/** Exported for tests. */
export async function enforceDelegateCoverage(
  finalResponse: string,
  toolIterations: number,
  session: AgentSession,
  provider: ChatProvider,
  signal: AbortSignal,
): Promise<string> {
  if (toolIterations === 0) return finalResponse;
  if (!finalResponse || finalResponse.length < 50) return finalResponse;
  // A turn whose deliverables are attached files is told to answer what was asked and list the
  // files, not to paste them (agent/citation-honesty.ts buildSynthesisRequiredDirective). Held to
  // the length of the evidence, a correct reply naming the four error codes asked for and the job's
  // three files was rewritten "for every item", and the job's whole answer shipped in its place.
  if (collectTurnArtifactAttachments(session).length > 0) return finalResponse;
  // A caption lists nothing: the list is on the stage, or was not what the person asked for.
  if (besideStage()) return finalResponse;

  // Coverage is about THIS turn's delegated evidence only — never a prior
  // turn's deliverable (which would otherwise win the richness score).
  const evidence = findRecentDelegateEvidence(session.getHistory(), { scopeToCurrentTurn: true });
  if (!evidence) return finalResponse;
  // Coverage holds an answer to ONE deliverable. A plan's report carries each step's result, and
  // steps overlap: two browser steps both summed the same catalogue (E2E 2026-10-12), and a step served
  // from earlier findings repeated them. Their items and length counted twice against a correct merged
  // answer, the correction asked for every one of them, and when it still came out short the raw report
  // shipped, step headings and duplicates included, as the reply.
  if ((evidence.planStepResults ?? 0) >= 2) return finalResponse;

  const initialCoverage = measureEvidenceCoverage(finalResponse, evidence);
  const finalItems = initialCoverage.textItems;
  const itemShortfall = initialCoverage.itemShortfall;
  const lengthShortfall = initialCoverage.lengthShortfall;

  if (!itemShortfall && !lengthShortfall) return finalResponse;

  // A computed aggregate is short by construction. The delegated run computed it with web_table
  // (computedAggregateKeys), the reply states that very figure, and the evidence it falls short of
  // is the listing the figure was computed over. Re-synthesizing "for all 18 items" turned a
  // correct 596 into 740 with four invented rows (E2E 2026-10-09, session 820e1171). Figure identity
  // against a value the tool computed, not text matching: a reply stating another total, or none,
  // is still checked for coverage.
  if (evidence.computedAggregateKeys && evidence.computedAggregateKeys.length > 0) {
    const stated = new Set<string>();
    addFigureKeys(stated, finalResponse);
    if (evidence.computedAggregateKeys.some((key) => stated.has(key))) {
      logAudit(
        "guardrail_flagged",
        { type: "coverage_shortfall_waived_computed_aggregate", evidenceItems: evidence.itemCount, finalItems },
        { sessionId: session.id, channel: session.channel, severity: "info" },
      );
      return finalResponse;
    }
  }

  // A15: Action-task exemption. Delete, move, archive, send, and similar
  // mutation tasks produce short confirmation responses that legitimately
  // do not enumerate all evidence items — the evidence is an intermediate
  // listing the agent fetched before acting, not the deliverable itself.
  // Replacing a valid "I deleted 3 emails" confirmation with the raw email
  // listing confuses the user and makes it look like nothing happened.
  const ACTION_COMPLETION_RE =
    /\b(deleted?|gelöscht|archiv(?:iert|ed?)|moved?|verschoben|sent|gesendet|forwarded?|weitergeleitet|replied?|beantwortet|created?|erstellt|cleared?|geleert|removed?|entfernt|marked?|markiert|emptied?|erfolgreich|successfully|abgeschlossen|erledigt|fertig)\b/i;
  const TRUNCATION_CLAIM_QUICK_RE =
    /\b(abgeschnitten|truncated|cut off|nicht sichtbar|cannot see)\b/i;
  if (ACTION_COMPLETION_RE.test(finalResponse) && !TRUNCATION_CLAIM_QUICK_RE.test(finalResponse)) {
    return finalResponse;
  }

  // I14: Hallucinated-truncation detector. When the model's draft answer
  // CLAIMS the evidence is truncated, cut off, abgeschnitten, or "not
  // visible in my context" while substantial structured evidence is
  // actually sitting in the most recent tool result, no amount of
  // re-prompting will fix it — the model has convinced itself the data
  // is gone. Detect that pattern and present the evidence verbatim
  // instead of going through another LLM round-trip that will produce
  // the same hallucination.
  const HALLUCINATED_TRUNCATION_RE =
    /\b(abgeschnitten|truncated|cut off|nicht sichtbar|in meinem Kontext nicht|not visible|content (is|was) (truncated|missing|cut)|Ergebnis(?:blöcke|inhalt) (?:wurden?|ist|sind)\s+(?:hier\s+)?(?:abgeschnitten|nicht)|cannot see|kann (?:ich)? (?:die|den)\s+\w+\s+nicht (?:sehen|finden))/i;
  // Evidence is "rich" when EITHER it has many structured items OR it
  // is large in absolute terms relative to the draft. The item-only
  // gate misses unstructured prose deliverables and bold-numbered
  // headlines that the counter previously missed.
  const evidenceIsRich =
    (evidence.evidence.length >= 1500 && evidence.itemCount >= 5)
    || (evidence.evidence.length >= 1500
        && finalResponse.length < Math.ceil(evidence.evidence.length * 0.3));
  const draftClaimsTruncation = HALLUCINATED_TRUNCATION_RE.test(finalResponse);
  if (evidenceIsRich && draftClaimsTruncation) {
    logAudit(
      "hallucinated_truncation_bypass",
      {
        evidenceLength: evidence.evidence.length,
        evidenceItems: evidence.itemCount,
        finalLength: finalResponse.length,
        finalItems,
        bypassReason: "model_claimed_truncation_with_evidence_present",
      },
      { sessionId: session.id, channel: session.channel, severity: "warn" },
    );
    return evidence.evidence;
  }

  logAudit(
    "coverage_shortfall_resynthesis",
    {
      evidenceLength: evidence.evidence.length,
      evidenceItems: evidence.itemCount,
      finalLength: finalResponse.length,
      finalItems,
      itemShortfall,
      lengthShortfall,
    },
    { sessionId: session.id, channel: session.channel, severity: "warn" },
  );

  // E24: structured synthesis template with evidence enumeration. We give
  // the model a fill-in-the-blanks checklist so it has to visibly account
  // for each item rather than drift into a summary that drops rows.
  const enumerationTemplate = evidence.itemCount >= 3
    ? ` Use this structure:\n\n### All items from the evidence\n1. <first item — full text with source>\n2. <second item — full text with source>\n... continue for all ${evidence.itemCount} items.\n\n### Summary\n<one short paragraph>\n\n`
    : "";
  const instruction = [
    "COVERAGE CORRECTION: Your previous draft answer dropped material from the most recent delegated tool result.",
    `The delegated evidence contained ${evidence.itemCount} structured items (bullets, numbered list rows, or table rows) and ${evidence.evidence.length} characters of content,`,
    `but your draft contained only ${finalItems} items and ${finalResponse.length} characters.`,
    "Rewrite the answer NOW so it includes EVERY item, headline, source, URL, name, number, and source attribution from the delegated evidence above.",
    "If the evidence covers multiple sources (e.g. several news outlets, several repositories, several findings), your answer MUST visibly cover ALL of them \u2014 do not keep only the first source.",
    "Preserve the structure (numbered list, bullets, table) and headings of the evidence.",
    "Do NOT summarize, do NOT trim, do NOT collapse rows into 'and others', do NOT add markers like '(truncated)' or '(abgeschnitten)'.",
    "Do NOT claim the evidence is truncated, cut off, abgeschnitten, or invisible \u2014 the FULL evidence is in the tool result above and you MUST relay it verbatim.",
    "Do NOT call any tools \u2014 the evidence is already collected. Just rewrite the user-facing answer.",
    enumerationTemplate ? `\n\nREQUIRED OUTPUT TEMPLATE:${enumerationTemplate}` : "",
  ].filter(Boolean).join(" ");

  const resynth = await forceSynthesis(session, provider, signal, instruction);
  if (!resynth) {
    // Resynthesis failed entirely (e.g. local GPU returned null/empty after
    // a long session).  When rich evidence exists, always prefer surfacing the
    // coordinator's full answer over keeping the under-synthesized draft —
    // regardless of whether the draft claimed truncation.
    if (evidenceIsRich) {
      return evidence.evidence;
    }
    return finalResponse;
  }
  const cleanedResynth = sanitizeUserFacingAssistantResponse(resynth, 0);
  if (!cleanedResynth) return finalResponse;
  // I14: If the resynthesis ALSO claims truncation while rich evidence
  // exists, the model is locked into the hallucination. Bypass to the
  // raw evidence rather than ship either bad draft.
  if (evidenceIsRich && HALLUCINATED_TRUNCATION_RE.test(cleanedResynth)) {
    logAudit(
      "hallucinated_truncation_bypass",
      {
        evidenceLength: evidence.evidence.length,
        evidenceItems: evidence.itemCount,
        finalLength: finalResponse.length,
        finalItems,
        resynthLength: cleanedResynth.length,
        bypassReason: "resynthesis_repeated_truncation_claim",
      },
      { sessionId: session.id, channel: session.channel, severity: "warn" },
    );
    return evidence.evidence;
  }
  // Only accept if the resynthesis genuinely improved coverage.
  const resynthCoverage = measureEvidenceCoverage(cleanedResynth, evidence);
  const newItems = resynthCoverage.textItems;
  const improved = cleanedResynth.length > finalResponse.length * 1.2 || newItems > finalItems;
  if (!improved) {
    // Resynthesis did not materially improve the undercovered answer.
    // When rich delegated evidence exists, prefer that evidence over
    // keeping the incomplete summary that triggered correction.
    if (evidenceIsRich) {
      return evidence.evidence;
    }
    return finalResponse;
  }
  if (resynthCoverage.itemShortfall || resynthCoverage.lengthShortfall) {
    logAudit(
      "hallucinated_truncation_bypass",
      {
        evidenceLength: evidence.evidence.length,
        evidenceItems: evidence.itemCount,
        finalLength: finalResponse.length,
        finalItems,
        resynthLength: cleanedResynth.length,
        resynthItems: newItems,
        bypassReason: "resynthesis_still_under_coverage_threshold",
      },
      { sessionId: session.id, channel: session.channel, severity: "warn" },
    );
    return evidence.evidence;
  }
  return await rewriteTerminalResponseIfNeeded(cleanedResynth, toolIterations, session, provider, signal);
}

const CONTINUATION_CUE_RE = /\b(next (logical )?(step|action)|n[äa]chste (logische )?(schritt|aktion)|before summarizing|continue orchestration|continue with|drill down|inspect the contents|fetch the contents|final required action|determine the actual data file format|extract the raw numerical values)\b/i;
const USER_INTERACTION_CUE_RE = /\b(please confirm|confirm .* before|approval required|needs approval|ask the user|missing .* from the user|which one|which option|clarify|need the user to|authorization reference|approved target scope)\b/i;
/** How much of a workflow run's answer the cues above read: the head its frame showed until it carried the whole answer. */
const WORKFLOW_CUE_SCAN_CHARS = 1_600;

type PostOrchestrationDisposition = "continue" | "synthesize" | "ask_user" | "failure" | "none";

/** D2: a run_task_graph tool result carries {completed,failed,blocked} arrays. It is a failure when
 * the result is a genuine graph (has a `completed` array) and ANY node failed or was blocked — such a
 * graph did NOT deliver its objective. Pure/exported for direct unit testing; the classifier only
 * consults it when orchestration.taskGraphFailureDisposition is on. */
export function taskGraphResultIsFailure(metadata: Record<string, unknown>): boolean {
  if (!Array.isArray(metadata["completed"])) return false;
  const failed = Array.isArray(metadata["failed"]) && (metadata["failed"] as unknown[]).length > 0;
  const blocked = Array.isArray(metadata["blocked"]) && (metadata["blocked"] as unknown[]).length > 0;
  return failed || blocked;
}

/**
 * Whether a result's failure is a run that masked figures, and nothing else: an execute_plan whose
 * every failed step failed for that (maskedSteps), a workflow stopped by such a step
 * (blockedByMaskedFigures), or a single delegation whose own run masked them, with nothing under
 * it masked by another agent. A fan-out (parallel_delegate, run_task_graph) names no agent of its
 * own, so its failure stays its own.
 */
export function failureIsOnlyMaskedRuns(metadata: Record<string, unknown>): boolean {
  if (metadata["planExecution"] === true) {
    const failed = typeof metadata["failed"] === "number" ? metadata["failed"] : 0;
    const maskedSteps = Array.isArray(metadata["maskedSteps"])
      ? new Set(metadata["maskedSteps"].filter((id): id is string => typeof id === "string")).size
      : 0;
    return failed > 0 && maskedSteps >= failed;
  }
  if (metadata["blocked"] === true) return metadata["blockedByMaskedFigures"] === true;
  const agentName = metadata["agentName"];
  return typeof agentName === "string"
    && unbackedFiguresMasked(readExecutionRecord(metadata["specialistExecutions"]))
    && readMaskedRuns(metadata["maskedRuns"]).every((run) => run.agentName === agentName);
}

/**
 * An execute_plan call that ran no step — the orchestrator marking its own steps done — is no
 * orchestration: nothing was delegated, so there is nothing to synthesize, retry or count. Its report
 * still lists a step that failed in an earlier call, and read as a failure again it was the second
 * "consecutive delegation failure" that stopped the turn (session 305ed021, 2026-12-18: a plan's
 * signing step failed, the orchestrator marked its own step done, and the warden ended the turn with
 * no answer written). Known by the steps the call ran (`executed`); a report without that list is
 * read as before.
 */
function planCallRanNoStep(metadata: Record<string, unknown>): boolean {
  const executed = metadata["executed"];
  const nested = metadata["nestedCalls"];
  return Array.isArray(executed) && executed.length === 0 && !(Array.isArray(nested) && nested.length > 0);
}

/** The plan's failed steps this call ran; every failed step where the report does not say which ran. */
function planStepsFailedThisCall(metadata: Record<string, unknown>): number {
  const failed = typeof metadata["failed"] === "number" ? metadata["failed"] : 0;
  const executed = metadata["executed"];
  const outstanding = metadata["outstandingSteps"];
  if (!Array.isArray(executed) || !Array.isArray(outstanding)) return failed;
  const ran = new Set(executed.filter((id): id is string => typeof id === "string"));
  return outstanding.filter((step) => {
    const entry = step as { id?: unknown; status?: unknown } | null;
    return entry?.status === "failed" && typeof entry.id === "string" && ran.has(entry.id);
  }).length;
}

/**
 * What the turn owes after its delegations returned. `userCues: false` reads no question to the user
 * into a result's wording (USER_INTERACTION_CUE_RE): a workflow step's turn passes it while agents its
 * task names are still due.
 */
export function classifyPostOrchestrationDisposition(
  toolResultMessages: Array<LLMMessage & { metadata?: Record<string, unknown> }>,
  options: { userCues?: boolean } = {},
): PostOrchestrationDisposition {
  // D2 (run e3cf6c22): a run_task_graph with failed/blocked nodes emits "Task graph finished with
  // incomplete status" (tool-result-format.ts) — the success-only "Task graph completed" match below
  // misses it, so a FAILED graph was dropped from disposition entirely (→ none) and the failed-research
  // honesty backstop never armed. When the flag is on, recognize the incomplete-graph result too.
  const taskGraphFailureDisposition = getConfig().orchestration?.taskGraphFailureDisposition === true;
  const orchestrationResults = toolResultMessages.filter((message) => {
    // A fan-out that paused for the user's message (agent/steering-checkpoint.ts) has delivered
    // nothing to synthesize, retry or continue from: its work is still running, and the message the
    // model reads next decides what becomes of it. Its report says so; no directive is added to it.
    if ((message.metadata ?? {})["steeringCheckpoint"] === true) return false;
    const text = typeof message.content === "string" ? stripDelegatedRunRecord(message.content) : "";
    // execute_plan dispatches the delegations and workflows the markers below name, one level down,
    // so its OWN result carries none of them and matched nothing here. An iteration whose only call
    // was execute_plan therefore classified as "none" — which skips the entire post-orchestration
    // block, including the plan-driven continuation written for exactly this path and the failure
    // branch that arms the failed-research honesty backstop. Same defect class as the D2 note above.
    if ((message.metadata ?? {})["planExecution"] === true) return !planCallRanNoStep(message.metadata ?? {});
    const isWorkflowExecutionResult = /^Workflow\s+.+\s+\[[^\]]+\]\s+(blocked|completed)\./i.test(text);
    const isIncompleteTaskGraph = taskGraphFailureDisposition && text.includes("Task graph finished with incomplete status");
    return text.includes("Observed evidence:")
      && (
        text.includes("Delegated result from")
        || text.includes("Parallel delegation completed")
        || text.includes("Task graph completed")
        || isIncompleteTaskGraph
        || isWorkflowExecutionResult
        || text.includes("Ephemeral agent ")
      );
  });

  if (orchestrationResults.length === 0) {
    return "none";
  }

  let sawContinuationCue = false;

  for (const message of orchestrationResults) {
    const text = typeof message.content === "string" ? stripDelegatedRunRecord(message.content) : "";
    const metadata = message.metadata ?? {};
    const agentName = typeof metadata["agentName"] === "string"
      ? String(metadata["agentName"])
      : (text.match(/^Delegated result from\s+([^\s—]+)/m)?.[1] ?? "");
    const terminalState = typeof metadata["terminalState"] === "string" ? String(metadata["terminalState"]) : undefined;
    const delegationSucceeded = metadata["delegationSucceeded"] !== false;
    const delegationOutcome = typeof metadata["delegationOutcome"] === "string" ? String(metadata["delegationOutcome"]) : undefined;
    const delegationPartial = delegationOutcome === "partial";
    const evidenceMatch = EVIDENCE_SECTION_RE.exec(text);
    const observedEvidence = evidenceMatch
      ? text.slice(evidenceMatch.index + evidenceMatch[0].length).trim()
      : text;
    const hasInterruptedShape = /Partial progress before interruption:|Recovered evidence snippets from completed tools:/i.test(observedEvidence);
    const interruptedPartialWithoutUsableEvidence = agentName !== "computer_use_agent"
      && delegationPartial
      && (looksLikeInterruptedDelegationWithoutUsableEvidence(text) || (!hasInterruptedShape && looksLikeOrchestrationOnlyEvidence(observedEvidence)));


    // BEFORE the text sniffers below. The plan's report embeds every step's result verbatim, so a
    // step whose output merely contains "please confirm" or "which one" would hijack the whole
    // turn's disposition to ask_user — a genuine mid-plan clarification blocks in the ask_user tool
    // itself rather than being inferred from text here.
    if (metadata["planExecution"] === true) {
      const count = (key: string): number => (typeof metadata[key] === "number" ? metadata[key] as number : 0);
      // A plan with a failed step did not deliver its objective — classified as a delegation
      // failure so the failed-research honesty backstop arms, exactly as a failed graph is. A step
      // this call ran, though: one that failed in an earlier call was counted there.
      if (planStepsFailedThisCall(metadata) > 0) return "failure";
      // Steps the orchestrator still owes (its own, or blocked behind them) are not a failure: the
      // tool has said what remains, so continue the plan rather than synthesize over the gap.
      if (count("manual") + count("pending") > 0) sawContinuationCue = true;
      continue;
    }

    // run_workflow results carry the runtime's own structured verdict — trust
    // it over text heuristics. The completed-workflow instruction preamble
    // contains phrases like "marked incomplete" that the failure-keyword
    // sniff below misreads as failure evidence (audit 802d4791: a fully
    // successful sourced_presentation run was branded "[DELEGATION FAILED]",
    // the model re-ran the entire 10-minute job, and the warden then
    // force-stopped two SUCCESSFUL runs as "consecutive failures").
    // BEFORE the ask_user cue, as the plan report is: the frame carries the run's whole answer, so a
    // step that wrote "please confirm with the vendor" or "which one applies" turned the reply to a
    // job that had finished into a question to the user. A step that needs the user blocks in the
    // ask_user tool itself, which works inside a workflow step.
    // The cues that still read a run's answer read its head only, the 1,600 characters the frame
    // showed before it carried the whole answer: a "Next step: …" late in a finished job's report
    // turned the reply into more orchestration, past the directive that names its files.
    if (/^Workflow\s+\S+\s+\[[^\]]+\]\s+(?:blocked|completed)\./i.test(text)) {
      const answerHead = observedEvidence.slice(0, WORKFLOW_CUE_SCAN_CHARS);
      if (metadata["blocked"] === true || /^Workflow\s+\S+\s+\[[^\]]+\]\s+blocked\./i.test(text)) {
        // A run blocked on the user, a confirmation or a credential it needs, asks the user rather
        // than counting as a failed delegation, as it did while the cue came first.
        return USER_INTERACTION_CUE_RE.test(answerHead) ? "ask_user" : "failure";
      }
      const stepCount = typeof metadata["stepCount"] === "number" ? metadata["stepCount"] : undefined;
      const executedSteps = typeof metadata["executedSteps"] === "number" ? metadata["executedSteps"] : undefined;
      const artifactCount = Array.isArray(metadata["artifacts"]) ? (metadata["artifacts"] as object[]).filter((artifact) => !isScreenshot(artifact)).length : 0;
      const fullyExecuted = stepCount !== undefined && stepCount > 0 && executedSteps !== undefined && executedSteps >= stepCount;
      if (fullyExecuted || artifactCount > 0) {
        if (CONTINUATION_CUE_RE.test(answerHead)) {
          sawContinuationCue = true;
        }
        continue;
      }
    }

    if (options.userCues !== false && USER_INTERACTION_CUE_RE.test(text)) {
      return "ask_user";
    }

    if (/^Delegated result from .+ — TASK FAILED\./m.test(text)) {
      return "failure";
    }

    if (/^Ephemeral agent .+ failed\./m.test(text)) {
      return "failure";
    }

    // D2: a run_task_graph result carries {completed,failed,blocked} arrays. A graph with ANY failed
    // or blocked node did NOT deliver its objective — classify as a delegation failure so the
    // failed-research honesty backstop arms (else the turn synthesizes a confident from-memory answer
    // as if the graph had succeeded). Structural (metadata arrays), gated. The completed-array check
    // scopes this to genuine graph results, and a fully-successful graph (empty failed+blocked) falls
    // through to the normal success handling below.
    if (taskGraphFailureDisposition && taskGraphResultIsFailure(metadata)) {
      return "failure";
    }

    if (
      interruptedPartialWithoutUsableEvidence
      || !delegationSucceeded
      || delegationOutcome === "failure"
      || (!delegationPartial && terminalState && terminalState !== "completed")
      // Sniff only the delegated EVIDENCE, never the harness-built instruction
      // preamble above it — preamble wording must not be classifiable as a
      // failure signal (same defect class as the workflow case above).
      // Only an EXPLICIT success verdict (a `<final_answer status="success">` close) is trusted
      // over the prose sniff — the same rule as the model-visible frame in tool-result-format.ts.
      // The runtime's defaulted "success" is not a verdict.
      || (!delegationPartial && looksLikeStructuralDelegationFailure(observedEvidence))
      || (!delegationPartial && !isExplicitDelegationSuccess(metadata) && looksLikeDelegatedFailureEvidence(observedEvidence, delegationCarriesOwnEvidence(metadata)))
    ) {
      return "failure";
    }

    // A timed-out partial result carries enough evidence to synthesize from.
    // Force "synthesize" immediately rather than letting the model re-delegate.
    if (delegationPartial && terminalState === "timeout") {
      return "synthesize";
    }

    if (CONTINUATION_CUE_RE.test(text)) {
      sawContinuationCue = true;
    }
  }

  return sawContinuationCue ? "continue" : "synthesize";
}

// buildModelVisibleToolResult + its small pure text helpers (truncateForContext,
// truncatePlainText, escapeRegExp, stripAgentPrefix, stripWorkflowPreamble,
// looksLikeDelegatedFailureEvidence) were extracted to ./tool-result-format.ts
// (god-file seam). They touch no main-loop closure. Imported + re-exported above;
// classifyPostOrchestrationDisposition uses looksLikeDelegatedFailureEvidence from there.

export function buildTemporalContextPrompt(now: Date = new Date()): string {
  const formattedDate = now.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  const isoDate = now.toISOString().slice(0, 10);
  return [
    `Authoritative temporal context for this turn: today's date is ${formattedDate} (${isoDate}). Current year: ${now.getFullYear()}.`,
    "If the answer mentions the current date, year, recency, deadlines, schedules, or terms like today, latest, current, next, or recent, it must be consistent with this date.",
    "When tool results provide dated evidence, prefer the freshest dated evidence and never fall back to older model memory.",
  ].join(" ");
}

export async function runTurn(opts: RunTurnOptions): Promise<TurnOutput> {
  // Tell the prompt-cache warm-keeper the orchestrator model is busy (abort any
  // in-flight warm-up so it never queues ahead of this turn); re-arm on completion.
  markOrchestratorActivity({ stage: opts.stage !== undefined });
  // The intent readout's post-turn shadow (orchestration.intentReadout, agent/intent-shadow.ts):
  // every turn start aborts a shadow in flight, and a shadowed turn's reply is out before its
  // shadow is asked. `delivered` stays undefined for a turn that threw.
  let intentShadow: IntentShadowHandle | undefined;
  let delivered: TurnOutput | undefined;
  try {
    // Run the ENTIRE turn under the session's identity so that prompt assembly, personality, the
    // user-model, and durable memory all resolve to its owner's per-user store (multi-user auth):
    // the account by its id, a principal by its own segment. When auth is off nothing is
    // partitioned (back-compat). The per-tool wrap in tools/registry.ts re-sets the same identity
    // for each tool.
    // Establish a fresh per-turn phase-timing store, then run the turn inside it so
    // timedPhase() calls anywhere in the turn record into THIS turn's map.
    // sessionId/agentName/callSite are ATTRIBUTION, not scoping: they let the two
    // provider emitters stamp every `provider_model_call` row with the turn that
    // issued it. Without them the rows carry no session at all and model calls can
    // only be attributed to a turn by timestamp window.
    // The user-input channel is the one thing inherited: a workflow turn nested inside a chat
    // turn still reaches that chat's person, and a top-level turn from any other surface has none.
    const userInput = opts.userInput ?? currentRequestContext()?.userInput;
    // So is the turn id, which every turn has: the chat's request id, the one a gateway set around
    // this call, or the enclosing turn's for a nested one; a fresh one for a turn nobody named.
    const turnId = userInput?.turnId ?? currentRequestContext()?.turnId ?? randomUUID();
    const onApprovalPending = opts.onApprovalPending ?? currentRequestContext()?.onApprovalPending;
    const sender = opts.sender ?? currentRequestContext()?.sender;
    const userTimeZone = currentRequestContext()?.userTimeZone;
    const stageResults = opts.stage?.results ?? currentRequestContext()?.stageResults;
    // The person's language, for fixed text only (status lines, backstop messages). Inherited by a
    // nested turn, whose "message" is a workflow step written by the swarm, not by the person.
    const userMessageLanguage = currentRequestContext()?.userMessageLanguage
      ?? detectTurnUserLanguage(opts.userMessage, opts.session.getHistory(), opts.userWords);
    // The role of the person the turn answers to, as it stands now (agent/turn-role.ts): the sender's
    // in a chat of their own, else the session owner's, else the enclosing work's (a workflow step's
    // nested turn runs on a session of its own, which no sign-in created). Every delegation the turn
    // makes inherits it from the context (RequestContext.callerRole), and so do its tools.
    const callerRole = (await turnRole(opts.session, sender?.())) ?? currentRequestContext()?.callerRole;
    intentShadow = intentShadowTurnStarted({
      sessionId: opts.session.id,
      turnId,
      ...(opts.session.userId ? { userId: opts.session.userId } : {}),
      ...(opts.session.identity() ? { identity: opts.session.identity() } : {}),
      channel: opts.session.channel,
      userMessage: opts.userMessage,
      // Read now, before the turn records its message: the same digest the facet triage reads.
      priorTurnDigest: () => buildPriorTurnDigest(opts.session),
      // Any attribution already set means a turn (or a sub-agent) is running this one.
      nested: currentRequestContext()?.callSite !== undefined,
    });
    // What the person typed may say the previous answer was wrong (skillLibrary.userCorrectionSignal,
    // agent/user-correction.ts): judged beside this turn, which never waits for it. Only words a person
    // typed are judged: a scene or job template never corrects anything.
    if (opts.userWords?.trim() && currentRequestContext()?.callSite === undefined) {
      void checkPreviousTurnCorrection({
        sessionId: opts.session.id,
        channel: opts.session.channel,
        userMessage: opts.userWords,
        provider: resolveRoutingTierProvider,
      });
    }
    delivered = await runWithRequestContext(
      {
        identity: opts.session.identity(),
        sessionId: opts.session.id,
        agentName: "main",
        callSite: "main_turn",
        ...(userInput ? { userInput } : {}),
        ...(callerRole ? { callerRole } : {}),
        turnId,
        // Not inherited: a nested turn writes to its own session, which no chat.send started.
        ...(opts.requestId ? { chatRequestId: opts.requestId } : {}),
        ...(userMessageLanguage ? { userMessageLanguage } : {}),
        // Not inherited either: a nested turn's message is a workflow step, not the person's words.
        ...(opts.userWords !== undefined ? { userWords: opts.userWords } : {}),
        // Nor this: nobody hears what a workflow step writes.
        ...(opts.spoken ? { spoken: opts.spoken } : {}),
        // Nor this, though what a nested turn's tools return can be shown on it.
        ...(opts.stage ? { stage: opts.stage } : {}),
        ...(stageResults ? { stageResults } : {}),
        // Inherited: a turn nested in an eval turn is eval traffic too.
        ...(opts.session.channel === "eval" || currentRequestContext()?.evalTraffic ? { evalTraffic: true as const } : {}),
        // Inherited too: a specialist's or a workflow step's call that waits for an approver is
        // shown in the chat that asked (approval/routed.ts), and is asked for by the person who
        // sent that chat's message (tools/registry.ts approveUnderPolicy).
        ...(onApprovalPending ? { onApprovalPending } : {}),
        ...(sender ? { sender } : {}),
        // Inherited: the zone of the person's browser (chat.send), in which their tools read and
        // write a time of day: a schedule's "at nine", the time in a signature box.
        ...(userTimeZone ? { userTimeZone } : {}),
      },
      () => runWithPhaseTimings(async () => {
        // Progress messages (agent/turn-progress.ts): only for a surface that shows them live, and
        // closed before the turn returns, so every one is out before the answer.
        const progress = startTurnProgress(opts, userMessageLanguage);
        try {
          return await runTurnImpl(opts, progress);
        } finally {
          await progress?.close();
        }
      }),
    );
    return delivered;
  } finally {
    markOrchestratorIdle(opts.session.identity());
    intentShadowTurnEnded(intentShadow, delivered);
  }
}

/**
 * The turn's progress reporter, or undefined when the turn posts none: its surface did not ask for
 * them live (onProgressMessage: a channel, a scene, a turn nested in a workflow), or
 * orchestration.progressMessages is off.
 */
export function startTurnProgress(opts: RunTurnOptions, language: string | undefined): TurnProgressReporter | undefined {
  const orchestration = effectiveOrchestration();
  if (!opts.onProgressMessage || orchestration.progressMessages === false) return undefined;
  const onProgressMessage = opts.onProgressMessage;
  // Worded by the narration tier only: the routing tier is often the task model itself, and under
  // load it timed out on 10 of 13 messages. Without a narration model (or under a model preset,
  // which drops the tiers) every message keeps its fixed wording.
  const narrator = orchestration.progressMessagePhrasing !== false ? getChatProviderForTier("narration") : null;
  return followPersonWaits(createTurnProgressReporter({
    deliver: ({ kind, text }) => {
      const stored = opts.session.addProgressMessage({ kind, text });
      onProgressMessage(stored);
      return stored;
    },
    language: language ?? defaultReplyLanguage(),
    ...(narrator ? { phrase: modelPhraser(narrator) } : {}),
    phrasingTimeoutMs: orchestration.progressMessagePhrasingTimeoutMs ?? 3_000,
    bridgeDelayMs: orchestration.progressBridgeDelayMs ?? 2_500,
    isCoordinator: agentNameIsCoordinator,
    ...(opts.signal ? { signal: opts.signal } : {}),
    sessionId: opts.session.id,
  }), currentRequestContext()?.turnId);
}

async function runTurnImpl(opts: RunTurnOptions, progress?: TurnProgressReporter): Promise<TurnOutput> {
  const config = getConfig();
  // A PLAN BELONGS TO ONE TURN. The slot lives for the session TTL and nothing ever cleared it, so
  // every reader of it could be handed the PREVIOUS turn's plan: riskGatedQA judged this turn's
  // answer against last turn's acceptance criteria and inherited its riskTier, the oversight judge
  // read last turn's objective, decidePlanContinuation rendered [CONTINUE PLAN] for work already
  // finished, and execute_plan replayed last turn's results as this turn's evidence. runTurn is
  // called once per user message, and approvals resume inside the turn rather than re-entering it,
  // so clearing here is exactly "start of turn".
  await clearTurnPlanForSession(opts.session.id);
  // The base prompt is held still for this turn from here on — a personality or outcomes write
  // mid-turn must not re-prefill the whole request behind it.
  opts.session.beginTurnSystemPrompt();
  // Per-turn timeout — inline override wins, then the active effort profile's timeout
  // (0 = "unleashed"), then config, then default 15 min. (The gateway normally folds
  // the profile timeout into turnTimeoutOverrideMs already; this fallback covers
  // non-gateway callers.)
  const effortProfileTimeout = resolveEffortProfile(opts.effortTier).turnTimeoutMs;
  const resolvedTurnTimeoutMs = opts.turnTimeoutOverrideMs ?? effortProfileTimeout ?? config.gateway?.turnTimeoutMs ?? 1_800_000;
  // A non-positive resolved timeout (the `max` effort profile ships 0, an explicit
  // override of 0, or config 0) is treated as "as long as it needs" — but NOT truly
  // unbounded: a genuinely stuck turn must eventually release its session + abort
  // controllers instead of pinning them forever. 24h is far beyond any legitimate
  // turn, so it never interferes with real work while still bounding the leak.
  const MAX_TURN_CEILING_MS = 86_400_000;
  const turnTimeoutMs = resolvedTurnTimeoutMs > 0 ? resolvedTurnTimeoutMs : MAX_TURN_CEILING_MS;
  const turnAbort = turnTimeoutMs ? new AbortController() : undefined;
  const inertAbort = new AbortController();
  const turnStartMs = Date.now();
  // Hoisted above the deadline plumbing: the timers below read it to ask the
  // long-running-generation manager whether THIS turn holds an operator grant.
  const sessionId = opts.session.id;
  // Absolute deadline for this turn — captured when the abort timer is armed so a delegated sub-agent
  // can clamp to the parent's REMAINING budget (D3). MUTABLE: the delegation-wait exclusion (D5) pushes
  // it out while the orchestrator is BLOCKED awaiting a child, but never past turnDeadlineCeilingMs.
  let turnDeadlineMs = turnTimeoutMs ? turnStartMs + turnTimeoutMs : undefined;
  // D5's ceiling is the turn budget PLUS a delegation-wait allowance, not the bare
  // allowance. At the shipped config the two numbers were identical (both 1,800,000), so
  // extendDeadlineForDelegationWait resolved to max(D, min(D+w, D)) === D and D5 could not
  // move the deadline by a millisecond despite shipping default(true). The exclusion says
  // "the tier budget bounds the parent's OWN work, not its children's", which only means
  // anything if waiting on a child can push the deadline PAST the tier budget.
  const turnDeadlineCeilingMs = turnTimeoutMs ? turnStartMs + turnTimeoutMs + DELEGATION_WAIT_CEILING_MS : undefined;
  // The abort reason is TYPED. The provider salvage discriminates an operator cancel
  // (discard the partial — the user asked for it to stop) from a wall-clock deadline
  // (keep the partial — the run wanted to finish). A bare abort() reads as a cancel,
  // so the orchestrator's own deadline would throw away content the model had already
  // produced; with the output ceiling gone a single orchestrator completion can run
  // long enough for that to be the normal case, not the rare one.
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  // Liveness beat for the deadline above. Every delegated child's reasoning chunk and tool
  // call passes through here, which is the only evidence the parent has while it sits
  // blocked in delegate_to_agent. Declared before armTurnDeadline so the timer closes over
  // it rather than over a temporal-dead-zone binding.
  let lastSubAgentProgressAt = 0;
  const noteSubAgentProgress: NonNullable<RunTurnOptions["onSubAgentProgress"]> = (event) => {
    lastSubAgentProgressAt = Date.now();
    // Who is still working, at every depth, for the progress messages' milestones.
    progress?.noteSpecialist(event);
    opts.onSubAgentProgress?.(event);
  };
  // THE ORCHESTRATOR IS A GENERATION TOO.
  //
  // The beat above covers a turn BLOCKED on a delegate, which is where the long stretches
  // usually are — but not always. Session e95eec63 spent 1,084,567 ms inside the
  // orchestrator's OWN first completion, 38,668 characters of reasoning before a single tool
  // call, with no sub-agent yet in existence to report anything. Its deadline was watching a
  // signal that could not fire, and concluded the turn was dead.
  //
  // Its own text and reasoning are the same kind of evidence on the same clock, so they feed
  // the same timestamp.
  const noteChunk: NonNullable<RunTurnOptions["onChunk"]> = (text) => {
    lastSubAgentProgressAt = Date.now();
    opts.onChunk?.(text);
  };
  const noteReasoning: NonNullable<RunTurnOptions["onReasoning"]> = (text) => {
    lastSubAgentProgressAt = Date.now();
    opts.onReasoning?.(text);
  };
  // The deadline is SUSPENDED, not merely re-armed, while the turn holds an operator
  // unbounded grant. Audit 3959f3ac: the dock promised "let it finish naturally", the
  // operator chose it at 07:35:24, and this timer overrode the operator 19 minutes later —
  // because nothing outside sub-agent.ts could read the grant. It re-arms at the 24h
  // ceiling rather than clearing outright, so a granted turn still cannot pin its session
  // and abort controllers forever.
  const armTurnDeadline = (budgetMs: number, fireInMs = budgetMs): void => {
    if (!turnAbort) return;
    if (timeoutHandle) clearTimeout(timeoutHandle);
    timeoutHandle = setTimeout(() => {
      // A person is answering a question this turn asked (at any depth). Nothing is being
      // produced, and nothing should be: the wait's end credits its whole length back below.
      // Never past the absolute ceiling: a wait's length can come from the model (review #29).
      if (humanWaits.isWaiting() && Date.now() - turnStartMs < MAX_TURN_CEILING_MS) {
        armTurnDeadline(budgetMs, HUMAN_WAIT_RECHECK_MS);
        return;
      }
      if (longRunningGenerationManager.isTurnUnbounded(sessionId)) {
        // Same event the sub-agent side already logs when a grant re-arms ITS deadline
        // (sub-agent.ts, "unbounded_grant_rearmed_deadline") — this is that decision one
        // layer up, so it reads as one story in the audit log rather than two.
        logAudit("long_running_generation_auto_resolved", {
          agentName: "orchestrator",
          runSessionId: sessionId,
          reason: "turn_deadline_suspended_by_unbounded_grant",
          appliedAt: "expiry",
          turnTimeoutMs: budgetMs,
          ceilingMs: MAX_TURN_CEILING_MS,
        }, { sessionId, severity: "info" });
        turnDeadlineMs = Date.now() + MAX_TURN_CEILING_MS;
        armTurnDeadline(MAX_TURN_CEILING_MS);
        return;
      }
      // THE LAST HARD TIMER, AND THE ONE THAT ACTUALLY KILLED RUN 5.
      //
      // The sub-agent's own deadline became a liveness probe and correctly extended twice;
      // the gateway clock correctly paused for the delegation wait. Then this fired at
      // exactly 30:00 and cancelled a delegate that had been building for 1,611 seconds and
      // was still writing — the same wrong premise one layer up, that elapsed time is
      // evidence of a stuck run.
      //
      // The parent spends that whole time BLOCKED inside delegate_to_agent, so its own
      // liveness is its child's: every reasoning chunk and tool call the child emits arrives
      // here as a progress event. A child that produced within the last recheck window is
      // working, and aborting it discards real output — while a genuinely wedged child goes
      // silent and stops deferring within one window. The child runs under its own
      // loop and drift supervision, so nothing here needs to re-judge the CONTENT; it only
      // needs to stop treating the clock as the judge.
      const sinceProgressMs = lastSubAgentProgressAt > 0 ? Date.now() - lastSubAgentProgressAt : Infinity;
      const withinCeiling = Date.now() - turnStartMs < MAX_TURN_CEILING_MS;
      if (sinceProgressMs < DEADLINE_LIVENESS_RECHECK_MS && withinCeiling) {
        logAudit("progress_verifier_intervened", {
          agentName: "orchestrator",
          runSessionId: sessionId,
          verdict: "on_track",
          action: "turn_deadline_extended",
          reason: "delegated_child_still_producing",
          sinceProgressMs,
          recheckMs: DEADLINE_LIVENESS_RECHECK_MS,
          turnTimeoutMs: budgetMs,
        }, { sessionId, severity: "info" });
        turnDeadlineMs = Date.now() + DEADLINE_LIVENESS_RECHECK_MS;
        armTurnDeadline(budgetMs, DEADLINE_LIVENESS_RECHECK_MS);
        return;
      }
      turnAbort.abort(new DeadlineAbort(budgetMs));
    }, Math.max(0, fireInMs));
  };
  // Time spent waiting on the person is not the turn's own time: the deadline moves by exactly
  // that much when a wait ends. Not through the delegation-wait ceiling — a wait is bounded by
  // its own request deadline — and counted, so the delegation-wait credit for the call that
  // contained it does not grant the same minutes twice.
  // The liveness beat is credited too. Moving only the deadline left the beat where it was before
  // the wait, so the first check after a long answer measured the whole wait as silence and
  // aborted a turn that had been producing right up to its question (review #13).
  let humanWaitCreditedMs = 0;
  const humanWaits = trackHumanWaits(sessionId, (waitedMs) => {
    humanWaitCreditedMs += waitedMs;
    if (lastSubAgentProgressAt > 0) lastSubAgentProgressAt = Math.min(Date.now(), lastSubAgentProgressAt + waitedMs);
    if (!turnAbort || turnDeadlineMs === undefined || turnAbort.signal.aborted) return;
    turnDeadlineMs = Math.min(turnDeadlineMs + waitedMs, turnStartMs + MAX_TURN_CEILING_MS);
    armTurnDeadline(Math.max(0, turnDeadlineMs - turnStartMs), Math.max(0, turnDeadlineMs - Date.now()));
  }, { turnId: currentRequestContext()?.turnId });
  if (turnAbort && turnTimeoutMs) armTurnDeadline(turnTimeoutMs);
  // D5 (orchestration.excludeDelegationWaitFromTurnBudget): push the turn deadline out by `ms` (the
  // wall-clock the orchestrator sat BLOCKED awaiting a delegated child) and re-arm the abort, so the
  // tier budget bounds the parent's OWN work — not its children's. Bounded by the absolute ceiling;
  // a no-op when there is no timeout (max effort). Returns the new deadline to mirror onto the ctx.
  const extendTurnDeadlineForDelegationWait = (ms: number): number | undefined => {
    if (!turnAbort || turnDeadlineMs === undefined || turnDeadlineCeilingMs === undefined || ms <= 0) {
      return turnDeadlineMs;
    }
    turnDeadlineMs = extendDeadlineForDelegationWait(turnDeadlineMs, ms, turnDeadlineCeilingMs);
    // Re-arm through armTurnDeadline so the grant check applies to the EXTENDED deadline
    // too — a separate setTimeout here is how the grant got bypassed on the original path.
    armTurnDeadline(Math.max(0, turnDeadlineMs - turnStartMs), Math.max(0, turnDeadlineMs - Date.now()));
    return turnDeadlineMs;
  };

  // The grant is honoured the MOMENT the operator makes it, not at the next expiry: the
  // deadline is a timer, and a timer cannot poll. Without this a grant made one minute
  // before expiry would still let the abort fire and only be caught on the re-arm path.
  const onUnboundedGrant = (grantedRoot: string): void => {
    if (grantedRoot !== sessionId || !turnAbort || !turnTimeoutMs) return;
    logAudit("long_running_generation_auto_resolved", {
      agentName: "orchestrator",
      runSessionId: sessionId,
      reason: "turn_deadline_suspended_by_unbounded_grant",
      appliedAt: "grant",
      turnTimeoutMs,
      ceilingMs: MAX_TURN_CEILING_MS,
    }, { sessionId, severity: "info" });
    turnDeadlineMs = Date.now() + MAX_TURN_CEILING_MS;
    armTurnDeadline(MAX_TURN_CEILING_MS);
  };
  longRunningGenerationManager.on("lrg:unbounded", onUnboundedGrant);

  // Warden abort: allows the Warden to cancel this turn mid-flight on severe anomalies.
  const wardenAbort = new AbortController();
  registerSessionAbortController(sessionId, wardenAbort);
  // CTL-205 catch-up: a distributed cancel issued while no turn was live (or the
  // owning process was restarting) is consumed at turn start and aborts now.
  void consumePendingSessionCancel(sessionId).then((pending) => {
    if (pending && !wardenAbort.signal.aborted) {
      log.warn({ sessionId, reason: pending.reason, actor: pending.actor }, "Applying pending distributed cancel at turn start");
      wardenAbort.abort();
    }
  }).catch(() => { /* durable marker check is best-effort */ });
  // Fresh turn: clear any per-turn "operator stopped" latch so a stop in a
  // previous turn never auto-stops this one's long-running generations.
  longRunningGenerationManager.clearStopRequested(sessionId);
  // A grant is TURN-scoped. Without this it would silently make every later turn of a
  // long-lived session unbounded too — the same leak clearStopRequested exists to prevent.
  longRunningGenerationManager.clearUnbounded(sessionId);
  // Fan-out work paused for a steering message and never collected ends with the turn
  // (agent/steering-checkpoint.ts); the number keeps a replaced turn's late end off its successor's.
  const fanOutGeneration = beginTurnFanOuts(sessionId);
  // Mark this turn live so the user can steer it mid-flight (drained in the loop);
  // cleared in the finally below so the active flag never leaks across turns. The token
  // makes that clearing this turn's own: a superseded turn unwinding late cannot switch
  // off the turn that replaced it.
  const steeringToken = turnSteeringManager.markTurnActive(sessionId, opts.steeringToken);

  // Merge caller signal + timeout signal + warden signal: any source can cancel the turn.
  const allSignals: AbortSignal[] = [];
  if (opts.signal) allSignals.push(opts.signal);
  if (turnAbort) allSignals.push(turnAbort.signal);
  allSignals.push(wardenAbort.signal);
  const signal: AbortSignal = allSignals.length === 1
    ? allSignals[0]!
    : AbortSignal.any(allSignals);

  let unconsumedSteering: SteeringMessage[] = [];
  try {
    // Activate the effort profile for the whole turn so the scattered
    // getConfig().orchestration reads (via effectiveOrchestration()) and the
    // reasoning/prompt/iteration knobs pick it up without threading a parameter
    // through every helper.
    const out = await runWithEffortContext(opts.effortTier, () =>
      _runTurn({
        ...opts,
        steeringToken,
        onSubAgentProgress: noteSubAgentProgress,
        onChunk: noteChunk,
        onReasoning: noteReasoning,
      }, signal, turnAbort?.signal ?? inertAbort.signal, {
        deadlineMs: turnDeadlineMs,
        extendForDelegationWait: extendTurnDeadlineForDelegationWait,
        humanWaitCreditedMs: () => humanWaitCreditedMs,
        currentDeadlineMs: () => turnDeadlineMs,
      }, progress));
    // Steering that arrived after the last drain is handed back rather than folded in here. A
    // message typed while the answer was polished is read in the turn itself (the steering cut at
    // the terminal guards); what is left is one that came past the loop's ceiling, or in the moment
    // between the guards and this close. Closing in the same step as reading keeps a message from
    // slipping in between; the client sends what comes back as the next turn.
    unconsumedSteering = turnSteeringManager.closeTurn(sessionId, steeringToken).map(({ id, text }) => ({ id, text }));
    // The repair persistAssistantTurnState already applied to the saved answer, reused rather than
    // re-derived: saving can trim history, and a second pass over fewer known paths could repair
    // the returned copy differently. It is audited here only, where every turn passes exactly once.
    const pathRepair = takeFinalAnswerRepair(opts.session, out.response);
    for (const repair of pathRepair.repairs) {
      logAudit("artifact_path_repaired", { surface: "final_answer", from: repair.from, to: repair.to }, {
        sessionId,
        channel: opts.session.channel,
        severity: "info",
      });
    }
    const finalized = finalizeTurnOutput(
      pathRepair.repairs.length > 0 ? { ...out, response: pathRepair.text } : out,
      sessionId,
    );
    const qualityScorecard = finalized.qualityScorecard ?? buildTurnQualityScorecard({
      delegationCount: 0,
      shareFindingCount: 0,
      forcedSynthesisFired: false,
      wardenFailureCount: 0,
      finalAnswerLength: finalized.response.length,
      toolIterations: finalized.performance?.toolIterations ?? finalized.toolCallsExecuted,
      finishReason: finalized.performance?.finishReason ?? (finalized.blocked ? "blocked" : "unknown"),
      blocked: finalized.blocked,
      artifactCount: 0,
    });
    logAudit("turn_scorecard", { ...qualityScorecard }, {
      sessionId,
      channel: opts.session.channel,
      severity: "info",
    });
    return { ...finalized, qualityScorecard, ...(unconsumedSteering.length > 0 ? { unconsumedSteering } : {}) };
  } catch (err) {
    // A thrown/aborted turn (provider hard-timeout, the per-turn timeout abort, a
    // Warden cancel, or any unexpected throw) bypasses finalizeTurnOutput's
    // never-empty guard AND, historically, left no trace in the session record:
    // no audit event and no assistant message, so the failed turn was invisible
    // in exports/history (the user just saw their question hang). Record the
    // failure so it is always visible, then rethrow to preserve the gateway's
    // error contract (it surfaces status:error to the live client). Intentional
    // cancels (user stop / a superseding newer turn) are not recorded.
    const kind = classifyTurnFailure({
      callerAborted: opts.signal?.aborted === true,
      turnTimedOut: turnAbort?.signal.aborted === true,
      wardenAborted: wardenAbort.signal.aborted === true,
    });
    recordTurnFailure(opts.session, err, kind);
    logAudit("turn_scorecard", {
      ...buildTurnQualityScorecard({
        delegationCount: 0,
        shareFindingCount: 0,
        forcedSynthesisFired: false,
        wardenFailureCount: 0,
        finalAnswerLength: 0,
        toolIterations: 0,
        finishReason: kind,
        blocked: false,
        failed: kind !== "cancelled",
        artifactCount: 0,
      }),
    }, { sessionId, channel: opts.session.channel, severity: "error" });
    recordUnconsumedSteering(err, [...unconsumedSteering, ...turnSteeringManager.closeTurn(sessionId, steeringToken)]);
    throw err;
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    humanWaits.dispose();
    longRunningGenerationManager.off("lrg:unbounded", onUnboundedGrant);
    deregisterSessionAbortController(sessionId, wardenAbort);
    turnSteeringManager.markTurnDone(sessionId, steeringToken);
    endTurnFanOuts(sessionId, fanOutGeneration);
  }
}

// ── Turn-preparation phases ──────────────────────────────────────────────────
// The cleanly-separable pre-loop setup phases (prepareRateLimit,
// prepareInputGuardrails, recordUserTurnMessage, prepareReceptionistFastLane,
// prepareDocumentRag) and the blocked() TurnOutput builder were extracted to
// ./turn-prepare.ts (god-file seam). They thread state explicitly and depend on
// no main-loop closure. Imported above; _runTurn calls them exactly as before.

/**
 * Issue the up-front source-sensitivity judge call WITHOUT waiting for it, so it overlaps the
 * work between here and the await site (document-RAG retrieval) instead of running in series
 * in front of the orchestrator's first token. Returns null when there is no routing tier
 * (the caller logs that). The promise never rejects unhandled: a second consumer swallows the
 * rejection, and the await site observes the same rejection through `verdict` for its fail-safe
 * path. `abort()` cancels the request when the turn turns out not to need the verdict — the
 * signal is the turn signal composed with a controller of its own, so a turn cancel still
 * reaches the call.
 */
/**
 * Wall-clock bound on the facet triage.
 *
 * Set from what a routing-tier call actually costs on this backend rather than from a round
 * number: a 25-token call measured 2.1 s alone and 4.06 s with four in flight, and the
 * triage's own shape (a ~600-token warm prefix and up to 220 output tokens) is larger. A cap
 * below that floor would turn ordinary load into a permanent timeout.
 */
const TRIAGE_TIMEOUT_MS = 8000;

/** A link in the request. Structural; the same test the dynamic-guidance URL signal uses. */
const TURN_URL_RE = /https?:\/\/[^\s<>"'`)\]]+/i;

/** Discovery tools withheld after a search_agents no-match, so the model cannot loop on
 *  broader retries of a search that already came back empty. */
const DISCOVERY_TOOL_NAMES = new Set(["search_agents", "list_agents"]);

/**
 * The per-iteration call-site allowlist under `stableToolBlock: "freeze"`.
 *
 * Under freeze the wire array is never narrowed — that is the whole point — so the
 * restriction cannot be derived from it. An earlier version built the allowlist from the
 * (un-narrowed) active array, which meant it contained every tool and the discovery
 * refusal could never fire: the narrowing was silently DELETED rather than relocated, and
 * the model could keep re-calling search_agents after a no-match. Exported so both branches
 * are asserted directly instead of being inferred from a whole turn.
 */
export function buildIterationToolRestriction(input: {
  tools: ReadonlyArray<{ name: string }>;
  forcedTools: ReadonlyArray<{ name: string }>;
  forceToolChoice: boolean;
  withholdDiscoveryTools: boolean;
}): { allowed: Set<string>; reason: "must_orchestrate" | "discovery_withheld" } | undefined {
  // Forcing is the stronger restriction and subsumes the discovery one: the forced subset
  // is chosen for its ability to ADVANCE the turn, and a repeat search does not. That holds
  // only because `forcedTools` is cut from the DISCOVERY-NARROWED list (resolveIterationTools):
  // search_agents and list_agents are forced-orchestration tools themselves.
  if (input.forceToolChoice) {
    return { allowed: new Set(input.forcedTools.map((tool) => tool.name)), reason: "must_orchestrate" };
  }
  if (input.withholdDiscoveryTools) {
    return {
      allowed: new Set(input.tools.map((tool) => tool.name).filter((name) => !DISCOVERY_TOOL_NAMES.has(name))),
      reason: "discovery_withheld",
    };
  }
  return undefined;
}

/**
 * What one iteration offers: the tools it may CALL, the forced subset, the array on the wire, and
 * under `stableToolBlock: "freeze"` the call-site allowlist that carries the narrowing.
 *
 * The discovery withhold narrows what the iteration may call under BOTH wire policies; only the
 * wire array stays whole under freeze. It used to be skipped under freeze, so the forced subset was
 * cut from the full block and kept search_agents and list_agents (both forced-orchestration tools):
 * after a no-match, a forced iteration allowed the very search that had come back empty, and the
 * refusal for any other tool suggested it (review of 2026-10-05). Exported so the composition with
 * the real filterForcedOrchestrationTools is asserted under both policies.
 */
export async function resolveIterationTools<T extends { name: string }>(input: {
  tools: T[];
  freeze: boolean;
  withholdDiscoveryTools: boolean;
  /** The turn must orchestrate before answering and forcing is enabled. */
  forceWanted: boolean;
  /** Read only when forcing applies: whether this turn has recorded its plan yet. */
  planRecorded: () => Promise<boolean>;
}): Promise<{
  forcedPlanState: { planRecorded: boolean } | undefined;
  forcedTools: T[];
  forceToolChoice: boolean;
  streamTools: T[];
  restriction: ReturnType<typeof buildIterationToolRestriction>;
}> {
  const activeTools = input.withholdDiscoveryTools
    ? input.tools.filter((tool) => !DISCOVERY_TOOL_NAMES.has(tool.name))
    : input.tools;
  const wantForceToolChoice = input.forceWanted && activeTools.length > 0;
  // When forcing a tool call to compel orchestration, drop the always-available
  // direct memory/self tools so tool_choice:"required" can only be satisfied by a
  // real orchestration/delegation tool. Without this the slow model loops on
  // memory_store and never delegates (audit be828e39).
  const forcedPlanState = wantForceToolChoice ? { planRecorded: await input.planRecorded() } : undefined;
  const forcedTools = wantForceToolChoice ? filterForcedOrchestrationTools(activeTools, forcedPlanState) : activeTools;
  const forceToolChoice = wantForceToolChoice && forcedTools.length > 0;
  // Under "freeze" the wire array stays the turn's array; the narrowing that would have
  // been expressed by sending fewer schemas becomes this per-iteration allowlist, applied
  // where the call is dispatched. Without it, tool_choice:"required" over the full block
  // can be satisfied by memory_store — the loop audit be828e39 recorded.
  const restriction = input.freeze
    ? buildIterationToolRestriction({ tools: input.tools, forcedTools, forceToolChoice, withholdDiscoveryTools: input.withholdDiscoveryTools })
    : undefined;
  const streamTools = input.freeze ? input.tools : (forceToolChoice ? forcedTools : activeTools);
  return { forcedPlanState, forcedTools, forceToolChoice, streamTools, restriction };
}

/**
 * Two lines of the previous exchange, so a follow-up that carries no subject of its own
 * ("now do the other one") is labelled against what it refers to.
 *
 * Structural: present whenever a prior assistant turn exists, with no length gate. The three
 * existing follow-up detectors key on message length and on EN/DE cue words; this needs
 * neither, because the classifier reads the digest itself.
 */
function buildPriorTurnDigest(session: AgentSession): string | undefined {
  const history = session.getHistory();
  let priorUser: string | undefined;
  let priorAssistant: string | undefined;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]!;
    if (typeof message.content !== "string" || !message.content.trim()) continue;
    if (!priorAssistant && message.role === "assistant") priorAssistant = message.content.trim();
    else if (priorAssistant && !priorUser && message.role === "user") priorUser = message.content.trim();
    if (priorAssistant && priorUser) break;
  }
  if (!priorAssistant && !priorUser) return undefined;
  return [
    priorUser ? `User asked: ${priorUser.slice(0, 160)}` : "",
    priorAssistant ? `Assistant answered: ${priorAssistant.slice(0, 160)}` : "",
  ].filter(Boolean).join("\n");
}

// resolveRoutingTierProvider now lives in ./routing-tier-provider.js, so the delegation
// tool path can use it without importing the turn. Re-exported here because callers —
// including the routing eval — have always imported it from this module.
export { resolveRoutingTierProvider } from "./routing-tier-provider.js";

/**
 * Start the facet triage in the background (orchestration.routingTriage).
 *
 * Catalog-blind by construction, so it is issued here — alongside the judge and the document
 * retrieval — rather than after the embedding shortlist it will later be fused with.
 */
function startFacetTriage(
  userMessage: string,
  priorTurnDigest: string | undefined,
  timeoutMs: number,
  turnSignal: AbortSignal,
  inWorkflowStep: boolean,
): Promise<TriageOutcome> | null {
  const mode = effectiveOrchestration().routingTriage ?? "off";
  if (mode === "off") return null;
  // A scene or job step is already routed: its agent set, its task and its deliverable
  // were decided when the workflow was authored. Classifying it again buys nothing and
  // costs one routing-tier call per step — four of them on a four-step job.
  if (inWorkflowStep) return null;
  const provider = resolveRoutingTierProvider();
  // Label the provider rows this call produces. Without it every routing-tier call is
  // indistinguishable from the orchestrator's own — and under a model preset it runs on
  // the SAME model id, so nothing else could tell them apart.
  const outcome = runWithCallAttribution({ callSite: "routing_tier", agentName: "triage" }, () => runTriage(
    { userMessage, ...(priorTurnDigest ? { priorTurnDigest } : {}) },
    {
      timeoutMs,
      complete: async (messages, options) => (await provider.complete(messages, [], turnSignal, {
        maxTokens: options.maxTokens,
        controls: options.controls,
        responseFormat: options.responseFormat,
      })).content ?? "",
    },
  ));
  outcome.catch(() => { /* resolved shape only; runTriage never rejects */ });
  return outcome;
}

/** The up-front judge's verdict: source-sensitive or not, whether anyone answered, and who. */
interface UpfrontSourceSensitiveVerdict {
  sensitive: boolean;
  /** False for a reply with no yes/no in it: a non-answer, resolved to the fail-safe "clear". */
  answered: boolean;
  decidedBy: "laya" | "incumbent";
}

function startUpfrontSourceSensitiveClassifier(
  userMessage: string,
  turnSignal: AbortSignal,
  sessionId: string,
): { verdict: Promise<UpfrontSourceSensitiveVerdict>; abort: () => void } | null {
  // Under a model preset the tier resolver returns null for every tier, so without the
  // fallback this judge simply does not run on a preset deployment — and its verdict is the
  // single switch that arms forced research.
  const classifierProvider = effectiveOrchestration().routingTierPresetFallback === true
    ? resolveRoutingTierProvider()
    : getChatProviderForTier("routing");
  if (!classifierProvider && !layaConfigured()) return null;
  const abortController = new AbortController();
  const signal = AbortSignal.any([turnSignal, abortController.signal]);
  // Laya answers in milliseconds what the routing tier answers in one to two seconds on the shared
  // GPU, before the orchestrator's first call; decisions/decide.ts says when its answer is taken.
  const verdict = decideWithReadout<boolean>({
    point: SOURCE_SENSITIVE,
    state: { message: userMessage.slice(0, 2_000) },
    languageOf: userMessage,
    sessionId,
    signal,
    incumbent: async (decisionSignal) => {
      if (!classifierProvider) return undefined;
      const raw = await runWithCallAttribution({ callSite: "routing_tier", agentName: "source_sensitivity_judge" }, () =>
        classifierProvider
          .complete(buildSourceSensitiveQuestionJudgeMessages(userMessage), [], AbortSignal.any([signal, decisionSignal]))
          .then((resp) => resp.content ?? ""));
      // A reply with no yes/no token is no answer: fail-safe "clear", and not counted as agreement.
      return JUDGE_ANSWER_TOKEN_RE.test(raw) ? parseUngroundedClaimVerdict(raw) : undefined;
    },
    toKey: (sensitive) => (sensitive ? "yes" : "no"),
    fromKey: (key) => key === "yes",
    // The same question as one letter on the same model, where decisions.readout says so.
    readout: { provider: classifierProvider, agentName: "source_sensitivity_judge" },
  }).then((outcome) => ({ sensitive: outcome.value === true, answered: outcome.value !== undefined, decidedBy: outcome.decidedBy }));
  verdict.catch(() => { /* consumed at the await site, or discarded after abort() */ });
  return { verdict, abort: () => abortController.abort() };
}

async function _runTurn(
  opts: RunTurnOptions,
  signal: AbortSignal,
  timeoutSignal: AbortSignal,
  turnBudget?: {
    deadlineMs?: number;
    extendForDelegationWait: (ms: number) => number | undefined;
    /** Human-wait time already credited to the deadline, so far this turn. */
    humanWaitCreditedMs?: () => number;
    /** The deadline as it stands now, after every credit. */
    currentDeadlineMs?: () => number | undefined;
  },
  /** The turn's progress messages (agent/turn-progress.ts); absent when it posts none. */
  progress?: TurnProgressReporter,
): Promise<TurnOutput> {
  const { session, userMessage } = opts;
  const guardrailEvents: TurnOutput["guardrailEvents"] = [];
  const turnStartedAt = Date.now();
  // Scope the delegation reuse short-circuit to THIS turn's gathered facts:
  // a fresh user query must not be served stale facts from an earlier turn
  // (audit 2f4f5fe6). Sub-agent runs do not pass through _runTurn, so their
  // share_finding calls correctly accumulate into the current turn's set.
  beginFactTurn(session.id);
  let firstModelResponseMs: number | undefined;
  let llmCalls = 0;
  let llmTimeMs = 0;
  let toolCallsRequested = 0;
  let toolExecutionTimeMs = 0;
  let lastPromptMetrics = {
    systemPromptChars: 0,
    collapsedHistoryMessages: 0,
    collapsedHistoryChars: 0,
    promptChars: 0,
    toolSchemasChars: 0,
  };

  // ── A conversation that predates account ids runs no turn (multi-user auth) ─
  const legacyRefused = prepareLegacySession(session);
  if (legacyRefused) return legacyRefused;

  // ── Rate limit check ──────────────────────────────────────────────────────
  const rateLimited = await prepareRateLimit(session);
  if (rateLimited) return rateLimited;

  // ── Cost hard-budget gate (no-op unless cost.enforce) ─────────────────────
  const budgetBlocked = prepareCostBudget(session);
  if (budgetBlocked) return budgetBlocked;

  // ── Input guardrail ───────────────────────────────────────────────────────
  const inputBlocked = await prepareInputGuardrails(userMessage, session, guardrailEvents, opts._trustedWorkflowInput === true);
  if (inputBlocked) return inputBlocked;

  // ── Build message history + deterministic assistant-rename persistence ──────
  await recordUserTurnMessage(opts, session, userMessage);

  const detectedDynamicGuidance = buildDynamicTurnGuidance(userMessage);
  const hasTurnAttachments = Boolean(opts.userAttachments?.length);
  // Structural input class for routing: attachments outrank a link, a link outranks pasted
  // source, and plain text carries no signal at all. Language-independent by construction —
  // a URL is a URL and an attachment is an attachment in every language.
  const turnInputClass: "file_upload" | "url" | "codebase" | "text" =
    hasTurnAttachments
      ? "file_upload"
      : TURN_URL_RE.test(userMessage)
        ? "url"
        : hasSubstantialInlineTechnicalContent(userMessage)
          ? "codebase"
          : "text";

  // ── Receptionist fast lane ────────────────────────────────────────────────
  // Opt-in first-contact gatekeeper (config.receptionist.enabled). When no task
  // intent was detected, try answering a trivial conversational turn with a tiny
  // routing-tier model + a compressed memory capsule, skipping the full system
  // prompt, tool loading, and the swarm loop. Any miss — registered escalate
  // term, no routing tier, model escalation, error — returns null and falls
  // through to the full path below, so this only ever shortcuts trivial turns.
  // The user message is already recorded and input guardrails have already run.
  // Runs BEFORE document-RAG augmentation so a trivial "hi" never pays the
  // (CPU-bound) engram search cost; turns WITH attachments skip the fast lane so
  // their files are always ingested + injected below.
  //
  // The agent the user directed this turn to (`--agent NAME`). allowedAgents narrows routing to it,
  // and that alone let the orchestrator answer the turn itself: code_analyst never ran on two
  // diagnoses the E2E suite pinned to it (2026-10-07), and the agent evaluations that pin an agent
  // this way were measuring the orchestrator. Until that agent has run, the turn delegates to it.
  // Read before the fast lane, which skips such a turn: small talk directed to an agent was answered
  // by the front desk, and the agent never ran (review of 75aa697, 2026-10-08).
  const directiveAgent = opts.directiveAgent?.trim() || undefined;
  // The request in English, for every catalog search this turn makes with it
  // (agent/routing-english.ts). Asked for here, beside the front desk, so the discovery capsule
  // — which races the prompt's assembly — finds it done.
  // Searched with the person's typed words (catalogSearchText): an attachment's inlined analysis in
  // front of them is context, not the request.
  const catalogQuery = catalogSearchText(userMessage, opts.userWords);
  if (getConfig().orchestration?.discoveryPrefetch) primeRoutingEnglish(catalogQuery);
  const fastLaneOutput = await prepareReceptionistFastLane({
    eligible: detectedDynamicGuidance === null && !hasTurnAttachments && directiveAgent === undefined && getConfig().receptionist?.enabled === true,
    userMessage,
    signal,
    opts,
    session,
    guardrailEvents,
    turnStartedAt,
  });
  if (fastLaneOutput) return fastLaneOutput;

  // ── Up-front source-sensitivity classifier: STARTED here, awaited below ─────
  // The classifier is a routing-tier call that reads only the user message, and it used to
  // run in series in front of the orchestrator's first token. It is now issued as soon as
  // its cheap preconditions are known — but NOT before the fast lane, which is the whole
  // point of where this sits.
  //
  // Starting it any earlier put it on the same llama-swap selector the receptionist uses
  // (both resolve to lmstudio/qwen) on a turn whose verdict nobody would ever read: measured
  // on the station, one 25-token call takes 2.1 s alone but 4.06 s with four in flight, so a
  // trivial "hi" paid contention for a discarded answer — and the discard itself was not free
  // either, because an aborted complete() used to log at ERROR and count a provider failure
  // (fixed in providers/lmstudio.ts, same wave). Below the fast-lane return, a turn the front
  // desk answered issues no classifier call at all.
  //
  // What the placement buys on the turns that DO get here is the overlap with
  // prepareDocumentRag: the engram search is CPU/IO work on another host, so that overlap is
  // free. Overlap with the orchestrator's own first GPU call is NOT claimed — no real turn was
  // measured for it. The preconditions known at this point (flag, tool mode, no computer-access
  // turn, a routing tier) decide whether the request is worth issuing; the two that are not
  // known yet (a reuse-prior-evidence follow-up, a document-RAG-grounded turn) are re-checked
  // at the await site, which aborts the request when either holds. The verdict handling and
  // audit rows live there, unchanged. `null` means no routing tier, so the await site can
  // still log `upfront_source_sensitive_no_routing_tier`.
  const upfrontClassifier = (
    effectiveOrchestration().upfrontSourceSensitiveClassifier === true
    && getConfig().agents.mainAssistant.toolMode === "orchestration_only"
    && !detectedDynamicGuidance?.computerAccessSensitive
  )
    ? startUpfrontSourceSensitiveClassifier(userMessage, signal, session.id)
    : null;

  // The turn's deliverable intent, classified ONCE. Every finalization gate below
  // (auto-build, relay suppression, false-completion nets) consumes this single
  // object — N gates independently re-classifying the same message is exactly how
  // the two-autopilot conflicts of v0.30/v0.31 happened. Classified before the discovery
  // prefetch starts, whose routing arm asks the intent readout only for a request the word
  // lists do not already see.
  const deliverableIntent = classifyDeliverableIntent(userMessage);

  // ── The --auto forced first call and the intent readout ─────────────────────
  // Under orchestration.autonomousModeAntiRefusal an --auto turn that asks for an artifact has its
  // first tool call forced (autonomousArtifactBuild below). Two arms say a turn is one: the
  // deliverable-intent word lists, here, and the discovery prefetch's routing, below. Neither reads
  // what the request asks the assistant to do. The word lists match verbs and nouns, so "Wie
  // erstelle ich eine Präsentation in PowerPoint?" was forced exactly like "Erstelle eine
  // Präsentation …", and a question is never to be forced (decision of 2026-10-09). So the word-list
  // arm asks the intent readout too (startProduceIntentRead, the same read as the routing arm's),
  // started here, the moment the lists have fired, so its two calls overlap the judge, the document
  // retrieval and the prompt assembly. A reading that the request asks for an answer (converse,
  // GATHER, VERIFY) releases this arm.
  // That releases the questions the readout reads as questions, not every question. On the probe
  // of 2026-10-09 (the Halo, the read as asked here) a question about a tool or a technique read an
  // answer every time ("… in PowerPoint?", "… with Hugo?", "… in Excel?"), but a question how to
  // make the thing itself, with no tool named, read PRODUCE in both orders every time: "How do I
  // make a good slide about tides?", "How can I build a website for my bakery?", "Wie erstelle ich
  // ein PDF-Flugblatt?" and seven more the word lists fire on, 30 of the 54 reads of those 18
  // questions. Such a question is still forced.
  // Nor does every build stay forced: the E2E request to run the verified_research_brief workflow
  // reads GATHER in the served order, so this arm releases it; there the source-sensitivity
  // judge's research requirement forces the first call (its readout read yes on 5 of 5 probe reads).
  // Without a reading, as the user ruled (decision 6, option 3), the word lists decide as they
  // always did only where the deployment can never give one ("unavailable": a Claude routing tier,
  // a server without token logprobs, no provider), and there a question among them is forced too.
  // On such a deployment every --auto build would otherwise lose the call that keeps it from being
  // answered inline. Where the readout can read, a read that gave nothing this time ("missed": a
  // timeout, an error, one option order alone, no mode facet) releases the arm, so no question is
  // forced because one read failed; a build there is left to the orchestrator for that turn. That
  // is rare: on the Halo the read, both orders at once and the mode line alone, came back in time
  // on all 68 probe reads of new messages, with less than a second to spare after the server's
  // slots had been overwritten (PRODUCE_INTENT_READ_TIMEOUT_MS). The routing arm, whose own signal
  // is the top agent's tools rather than anything in the request, forces only on a reading of
  // work, and never without one, "unavailable" included. Neither arm asks on a workflow step,
  // which is never forced, or on an --agent directive turn, whose directive forces the call until
  // its agent has run (see the routing arm below); there the word lists decide as before. With the
  // flag off or without --auto nothing is asked.
  // --auto is the turn's unattended flag, not its approval: the harness lab runs --auto tasks with
  // its own approval callback, and keyed on autoApprove its turns were never armed, so the lab
  // measured a base the chat never runs (RunTurnOptions.unattended).
  const unattended = opts.unattended ?? opts.autoApprove === true;
  const autoArtifactArmed = (getConfig().orchestration?.autonomousModeAntiRefusal ?? false)
    && unattended;
  // Typed by assertion: it may be assigned inside the prefetch's callback, which narrowing does
  // not follow.
  let produceIntentRead = null as Promise<ProduceIntentReadOutcome> | null;
  /** The read's outcome once awaited; null on a turn that asked none. */
  let intentReadOutcome: ProduceIntentReadOutcome | null = null;
  const startIntentRead = (arm: "word_list" | "routing"): void => {
    const priorTurnDigest = buildPriorTurnDigest(session);
    produceIntentRead = startProduceIntentRead({
      userMessage,
      ...(priorTurnDigest ? { priorTurnDigest } : {}),
      sessionId: session.id,
      signal,
      arm,
    });
  };
  if (autoArtifactArmed && deliverableIntent.wantsArtifact && session.channel !== "workflow" && directiveAgent === undefined) {
    startIntentRead("word_list");
  }

  // ── Discovery prefetch: STARTED here, consumed by the first prompt assembly ──
  // It reads only the user's message and the turn's agent grant, so like the judge above it starts
  // the moment the fast lane has declined the turn (finding 2026-10-05). Started inside the first
  // prompt assembly it began only after the judge's wait and the document retrieval, and its
  // embedding round-trip (capped at DISCOVERY_PREFETCH_BUDGET_MS) sat on the path to the first
  // orchestrator token instead of behind them. Never rejects; iteration 0 awaits it.
  // A step that runs without the catalog tools (below) gets a capsule that names no workflow.
  // On an --auto turn under orchestration.autonomousModeAntiRefusal the capsule's routing is also
  // read back (prefetchRoutedToDeliverableEmitter): a top agent that holds a deliverable-emitting
  // tool. With an embedding model every agent the prefetch admits is high confidence, so on the
  // deployed stack that reads the top agent's tools and not the request, and a question routed
  // there would be forced too. Such a turn asks the intent readout instead, started here so its
  // two calls overlap the document retrieval and the prompt assembly: only a reading that the
  // request asks for something to be made or done arms the same forced first tool call as an
  // artifact request the word lists recognise (autonomousArtifactBuild below). A request the word
  // lists see has had the read started for it above, and a workflow step is never forced, so
  // neither asks here. Nor does an --agent directive turn: the directive forces the call until its
  // agent has run, and the delegation that runs it releases this arm, so the verdict would change
  // nothing and its wait would only delay the first token. (A plan step that attempted the agent
  // and failed releases the directive without counting as a delegation; that turn is left to the
  // orchestrator, as a turn without a reading is.)
  // Set before iteration 0's prompt assembly finishes awaiting the prefetch, and never on a late
  // or failed prefetch. autoArtifactArmed is the one gate on this path: the flag and unattended
  // are not checked again for it below, so every other turn starts the prefetch exactly as before,
  // asks no readout and can never be armed by it.
  let prefetchRoutedToDeliverable = false;
  // How many agents the capsule admitted, when it came within its budget: the loop-brake reroute
  // below re-dispatches the request only where routing found a specialist for it. Zero on a late,
  // failed or empty prefetch, and with the prefetch off.
  let prefetchAdmittedAgentCount = 0;
  const startedDiscoveryPrefetch = getConfig().orchestration?.discoveryPrefetch
    ? startDiscoveryPrefetch({
      userMessage: catalogQuery,
      sessionId: session.id,
      ...(opts.allowedAgents ? { allowedAgents: opts.allowedAgents } : {}),
      ...(opts._withoutWorkflowCatalog ? { withoutWorkflows: true } : {}),
      onCapsuleAgents: (agents) => {
        prefetchAdmittedAgentCount = agents.length;
        if (!autoArtifactArmed) return;
        prefetchRoutedToDeliverable = prefetchRoutedToDeliverableEmitter(agents);
        if (prefetchRoutedToDeliverable && !deliverableIntent.wantsArtifact && session.channel !== "workflow"
          && directiveAgent === undefined) {
          startIntentRead("routing");
        }
      },
    })
    : undefined;

  // ── Facet triage (orchestration.routingTriage) ──────────────────────────────
  // Issued alongside the judge and the document retrieval, not after the embedding
  // shortlist: the prompt names no catalog entry, so it has nothing to wait for. In
  // "shadow" it only produces audit rows — the turn is unchanged — so the agreement with
  // the judge it is meant to replace can be measured before anything depends on it.
  const facetTriagePromise = startFacetTriage(
    userMessage,
    buildPriorTurnDigest(session),
    TRIAGE_TIMEOUT_MS,
    signal,
    session.channel === "scene",
  );

  // ── Document RAG augmentation ───────────────────────────────────────────────
  // Runs AFTER the fast lane, so trivial turns never pay the engram search cost.
  // Auto-ingests files attached this turn into the session corpus (engram, via
  // the file-MCP extractor) and injects the most relevant excerpts as a transient
  // [DOCUMENT CONTEXT] system message so the assistant answers from the source.
  // No-op when documentRag is disabled / engram is unreachable. Never fatal.
  const { documentRagFoundDocs, documentsAttachedThisTurn, shownExcerpts: documentContextExcerpts } = await prepareDocumentRag({
    detectedDynamicGuidance,
    userMessage,
    opts,
    session,
    ...(progress ? { reportProgress: (facts: TurnProgressFacts) => progress.report(facts) } : {}),
  });

  const priorDelegateEvidenceForFollowUp = findRecentDelegateEvidence(session.getHistory());
  const reusePriorDelegateEvidenceForFollowUp = shouldReusePriorDelegateEvidenceForSourceFollowUp(
    userMessage,
    detectedDynamicGuidance,
    priorDelegateEvidenceForFollowUp,
  );
  // Up-front source-sensitivity classification (orchestration.upfrontSourceSensitiveClassifier,
  // default off). The de-lex hardwired the sourceSensitive routing flag off, so a source-sensitive
  // question (how a specific real system works, a named operator, a price/law) is only recognised
  // AFTER the model drafts a tool-free answer — the post-draft guards then reject it and force
  // research, so the user sees "answer, then research" (audit a75e1c26 follow-up). When on, a cheap
  // routing-tier judge classifies the QUESTION up-front; a positive verdict feeds requiresDelegatedResearch,
  // which BOTH suppresses the throwaway draft AND forces the model to orchestrate research FIRST —
  // "research, then answer". Bounded: one routing-tier call per orchestration_only turn; skipped for a
  // reuse-prior-evidence follow-up, a computer-access turn, or a document-RAG-grounded turn (that
  // answer is grounded in the attached file, not memory). Fail-SAFE to off on any error — the
  // post-draft guards remain the backstop. The request itself was issued above — after the fast
  // lane declined the turn, overlapping the document-RAG search; this is where its verdict is
  // consumed.
  let upfrontSourceSensitive = false;
  // Did the judge actually PRODUCE a verdict? `upfrontSourceSensitive` is fail-safe: it
  // stays false when the call throws or replies with no yes/no token, so its value alone
  // cannot distinguish "judged not source-sensitive" from "never answered". The shadow
  // agreement statistic must not charge a provider failure to the triage as a disagreement.
  let upfrontJudgeAnswered = false;
  let upfrontJudgeDecidedBy: "laya" | "incumbent" | undefined;
  if (
    effectiveOrchestration().upfrontSourceSensitiveClassifier === true
    && getConfig().agents.mainAssistant.toolMode === "orchestration_only"
    && !reusePriorDelegateEvidenceForFollowUp
    && !detectedDynamicGuidance?.computerAccessSensitive
    && !documentRagFoundDocs
  ) {
    if (upfrontClassifier) {
      try {
        // Timed as its own phase so the wait stops landing in untrackedMs, where a turn could
        // not show that it spent two seconds on this verdict. This is the WAIT here, not the
        // call: the request went out before the document search, and the part of it that
        // overlapped that search is already inside the documentRag phase, so nothing is
        // counted twice.
        const upfrontVerdict = await timedPhase("sourceSensitiveJudgeWait", () => upfrontClassifier.verdict);
        upfrontSourceSensitive = upfrontVerdict.sensitive;
        // A reply with no yes/no token resolves to the fail-safe false; that is a
        // non-answer, not a verdict, and is excluded from the agreement statistic.
        upfrontJudgeAnswered = upfrontVerdict.answered;
        upfrontJudgeDecidedBy = upfrontVerdict.decidedBy;
        // Always log the verdict (not just the positive case) so the audit shows the classifier RAN
        // and what it decided — otherwise a silent "no" is indistinguishable from the classifier being
        // absent/disabled, which made the "did it fire?" question undiagnosable from the audit.
        // `answered` separates a judged "clear" from a reply with no verdict in it, which resolves to
        // the same fail-safe clear: "clear 6 of 6" could not rule out six empty replies (review of
        // the thinking-off verdicts, D3a).
        logAudit("guardrail_flagged", {
          type: upfrontSourceSensitive ? "upfront_source_sensitive_detected" : "upfront_source_sensitive_clear",
          answered: upfrontJudgeAnswered,
          ...(upfrontJudgeDecidedBy === "laya" ? { decidedBy: "laya" } : {}),
        }, { sessionId: session.id, severity: "info" });
      } catch (err) {
        log.debug({ err, sessionId: session.id }, "Up-front source-sensitivity classifier failed — relying on post-draft guards");
      }
    } else {
      // No routing tier configured → the classifier can't run. Log it so a missing/mis-set routing
      // model is distinguishable in the audit from the classifier running and returning "clear".
      logAudit("guardrail_flagged", { type: "upfront_source_sensitive_no_routing_tier" }, { sessionId: session.id, severity: "info" });
    }
  } else {
    // A follow-up reusing prior evidence, or a document-grounded turn: the verdict is not wanted.
    upfrontClassifier?.abort();
  }
  // ── Facet triage: shadow accounting ─────────────────────────────────────────
  // Awaited here because this is where the judge's verdict exists, and the agreement
  // between the two is the gate for ever letting the triage replace it. In "shadow"
  // nothing below reads the verdict — the row is the entire product of the call.
  //
  // The judge is SKIPPED on document-grounded and evidence-reuse turns (its verdict is
  // unwanted there, not merely unavailable), so those turns are recorded with the
  // structural flags and excluded from the agreement statistic rather than counted as
  // disagreements — comparing against a verdict that was never produced would make the
  // gate unreachable.
  const facetTriage = facetTriagePromise ? await facetTriagePromise : null;
  if (facetTriage) {
    // Comparable only when the judge was eligible AND actually answered. Testing
    // eligibility alone recorded every provider failure as a judged `false`, so a bad
    // window of backend errors would have looked like the triage disagreeing.
    const judgeComparable = !reusePriorDelegateEvidenceForFollowUp
      && !documentRagFoundDocs
      && !!upfrontClassifier
      && upfrontJudgeAnswered;
    logAudit("routing_triage_decided", {
      mode: effectiveOrchestration().routingTriage ?? "off",
      promptVersion: TRIAGE_PROMPT_VERSION,
      ok: facetTriage.verdict !== null,
      failureReason: facetTriage.failureReason ?? null,
      attempts: facetTriage.attempts,
      elapsedMs: facetTriage.elapsedMs,
      verdict: facetTriage.verdict
        ? {
            mode: facetTriage.verdict.mode,
            domain: facetTriage.verdict.domain,
            deliverable: facetTriage.verdict.deliverable,
            decision: facetTriage.verdict.decision,
            multi: facetTriage.verdict.multi,
            alone: facetTriage.verdict.alone,
            sourceSensitive: facetTriage.verdict.sourceSensitive,
            confidence: facetTriage.verdict.confidence,
            language: facetTriage.verdict.language,
            missingCount: facetTriage.verdict.missing.length,
          }
        : null,
      // The gate: does `source_sensitive` reproduce the judge it would replace?
      judgeComparable,
      // Why it is not comparable, so a run of nulls is diagnosable rather than mysterious.
      judgeStatus: !upfrontClassifier
        ? "not_started"
        : !upfrontJudgeAnswered
          ? "no_answer"
          : (reusePriorDelegateEvidenceForFollowUp || documentRagFoundDocs)
            ? "verdict_unwanted"
            : "answered",
      judgeVerdict: judgeComparable ? upfrontSourceSensitive : null,
      sourceSensitiveAgrees: judgeComparable && facetTriage.verdict
        ? facetTriage.verdict.sourceSensitive === upfrontSourceSensitive
        : null,
      structural: {
        documentGrounded: documentRagFoundDocs,
        reusePriorEvidence: reusePriorDelegateEvidenceForFollowUp,
        autonomous: unattended,
        // What the turn physically carries, as a taxonomy input modality. Purely
        // structural — an attachment, a link, or pasted source — and the signal the fusion
        // uses to prefer an agent that can actually READ the input over one that merely
        // matches the topic.
        inputClass: turnInputClass,
      },
    }, { sessionId: session.id, severity: "info" });
  }
  const effectiveToolMode: MainAssistantToolMode | undefined = detectedDynamicGuidance?.computerAccessSensitive && !detectedDynamicGuidance?.pentestSensitive
    ? "delegate_only"
    : ((detectedDynamicGuidance?.freshnessSensitive || ((detectedDynamicGuidance?.sourceSensitive || upfrontSourceSensitive) && !reusePriorDelegateEvidenceForFollowUp) || detectedDynamicGuidance?.artifactSensitive)
        ? "orchestration_only"
        : undefined);
  const initialDynamicGuidance = reusePriorDelegateEvidenceForFollowUp
    ? null
    : effectiveToolMode
    ? (buildDynamicTurnGuidance(userMessage, effectiveToolMode) ?? detectedDynamicGuidance)
    : detectedDynamicGuidance;
  // Canonical research subject for source-sensitive / required-research
  // delegations. A bare follow-up like "validate your response" carries no
  // topic; fold in the prior turn's request + answer so the specialist
  // researches the right thing instead of bouncing with "what should I
  // research?" (regression: session 3a35cff0).
  const { priorUserRequest, priorAssistantAnswer } = extractPriorTurnContext(session.getHistory(), userMessage);
  const researchSubject = buildEffectiveResearchSubject(userMessage, priorUserRequest, priorAssistantAnswer);
  // The model's OWN build spec, rescued when the research-first rewrite or the
  // surplus-delegation filter discards a builder delegation. The corrective build
  // uses it as the blueprint instead of running on generic facts alone (audit
  // c2f76a00: a detailed quiz-app spec was dropped → 4KB welcome page got built).
  let stashedBuilderTaskSpec: string | null = null;
  const stashDiscardedBuilderTask = (spec: string): void => {
    if (!stashedBuilderTaskSpec) stashedBuilderTaskSpec = spec;
  };
  const priorEvidenceFollowUpPrompt = reusePriorDelegateEvidenceForFollowUp && priorDelegateEvidenceForFollowUp
    ? buildPriorEvidenceFollowUpPrompt(priorDelegateEvidenceForFollowUp)
    : "";
  // Reuse-don't-re-research nudge (audit 17f53ed0): broader, structural sibling of the
  // narrow source-sensitive reuse path above — keeps a refinement turn from re-running
  // the full research mission whose evidence is already in this session's history.
  const sessionEvidenceReuseNudge = shouldNudgeSessionEvidenceReuse({
    enabled: effectiveOrchestration().reuseSessionEvidenceOnRefinement === true,
    narrowReuseAlreadyFired: reusePriorDelegateEvidenceForFollowUp,
    priorEvidence: priorDelegateEvidenceForFollowUp,
    userMessage,
  })
    ? buildSessionEvidenceReuseNudge(priorDelegateEvidenceForFollowUp!)
    : "";
  if (sessionEvidenceReuseNudge && priorDelegateEvidenceForFollowUp) {
    logAudit("session_evidence_reuse_nudged", {
      evidenceChars: priorDelegateEvidenceForFollowUp.evidence.length,
      evidenceItems: priorDelegateEvidenceForFollowUp.itemCount,
    }, { sessionId: session.id });
  }
  let allowedToolNames = getMainAssistantToolNames(effectiveToolMode);
  const suppressAgentCatalogTool = Boolean(
    (initialDynamicGuidance?.freshnessSensitive || initialDynamicGuidance?.sourceSensitive || initialDynamicGuidance?.artifactSensitive)
    && !isExplicitAgentCatalogRequest(userMessage),
  );
  if (suppressAgentCatalogTool) {
    allowedToolNames = allowedToolNames.filter((toolName) => toolName !== "list_agents");
  }
  // A scene or job step runs a workflow that is already running, with the agents its author named.
  // With the catalog tools it searched for that workflow, which its own task names, tried to run it
  // again, and ran a different scene in place of its agents (E2E 2026-10-08). load_tool cannot bring
  // them back: it loads direct tools only, and these are orchestration tools.
  if (opts._withoutWorkflowCatalog) {
    allowedToolNames = allowedToolNames.filter((toolName) => !isWorkflowCatalogToolName(toolName));
  }
  // A step whose task names its agents runs those agents (agent/workflow-step-pipeline.ts). Agent and
  // skill discovery spent its model calls and proposed agents its scene does not allow. A step whose
  // task names none keeps them.
  if (opts._workflowStepPipeline?.length) {
    allowedToolNames = allowedToolNames.filter((toolName) => !WORKFLOW_STEP_DISCOVERY_TOOL_NAMES.has(toolName));
  }
  if (opts.stage) allowedToolNames = [...allowedToolNames, STAGE_TOOL];
  const allowedToolNameSet = new Set(allowedToolNames);
  const recentWorkflowAuthoringMaintenanceContext = hasRecentWorkflowAuthoringMaintenanceContext(session.getHistory());
  const workflowCatalogSignal = detectWorkflowCatalogSignal(userMessage);
  const approvedRunCandidateFollowUp = detectApprovedRunCandidateFollowUp(session.getHistory(), userMessage);
  // `let`, not const: load_tool (lean tool catalog) widens the live turn mid-loop
  // by reassigning this. `activeTools` is re-derived from it on every iteration,
  // so a reassignment is picked up by the next model call with no other plumbing.
  let tools = stageToolFirst(getToolsAsLLMDefs(allowedToolNames));
  // Register tool schema size on the session so the history trimmer accounts
  // for the full actual prompt cost (system + tool schemas + history), and the
  // context window of the model actually running this turn so the trimmer
  // budgets against the real window rather than the global default.
  session.setToolSchemasChars(JSON.stringify(tools).length, tools.length);
  // Resolve through the active preset: the dashboard Local⇄Claude switch can carry
  // its own contextWindow, and passing the raw default made the trimmer budget
  // against a window the turn is not actually running on.
  session.setContextWindow(applyActiveModelPreset(getConfig().agents.defaults.model).contextWindow);
  // --auto answers the approvals of this turn's tools itself, except a humanInLoopSteps step, which
  // is enforced unconditionally (tools/registry.ts): that one goes to the caller's callback, and
  // with none it is refused. Sub-agents and nested workflow turns inherit this callback with their
  // own steps added. executeTool marks a step as one (ApprovalRequest) and this callback passes it
  // on marked, so an outer --auto callback does not answer it either.
  const resolvedApprovalCallback: ApprovalCallback | undefined = opts.autoApprove
    ? autoApprovingCallback(opts.approvalCallback, opts.humanInLoopSteps)
    : opts.approvalCallback;

  const carriedSwarmTasks = loadPreviousTurnSwarmTasks(session.getHistory());
  const carriedSwarmTaskFingerprint = stableSerialize(carriedSwarmTasks);
  // The judge's verdict, for the delegations this turn makes (the research gate's turn trigger in
  // tools/sub-agent.ts). Undefined on every turn the judge did not flag, and then the context
  // carries no field at all.
  const turnEvidence = turnEvidenceRequirement({
    upfrontSourceSensitive,
    channel: session.channel,
    workflowDepth: opts._workflowExecutionStack?.length ?? 0,
    ...(opts.directiveAgent ? { directiveAgent: opts.directiveAgent } : {}),
  });
  const toolContext: ToolContext = {
    sessionId: session.id,
    workspacePath: session.getWorkspacePath(),
    userId: session.userId,
    identity: session.identity(),
    // The role runTurn put on this turn's context: the one the turn answers to now (agent/turn-role.ts),
    // else the one it inherited, as a workflow step's nested turn on a session no sign-in created,
    // whose tools answer to the person who started it.
    userRole: currentRequestContext()?.callerRole ?? session.userRole,
    approvalCallback: resolvedApprovalCallback,
    // An unattended run (auto mode, no input channel) answers ask_user itself — "no user is here,
    // continue on your stated assumption". Before, the tool refused and the model looped on it.
    inputCallback: opts.inputCallback ?? (unattended ? unattendedInputCallback : undefined),
    requestUserInput: bindRequestUserInput({ requesterSessionId: session.id, signal }),
    onSubAgentProgress: opts.onSubAgentProgress,
    ...(progress ? { reportProgress: (facts: TurnProgressFacts) => progress.report(facts), onPersonAsked: () => progress.personAsked() } : {}),
    onComputerAction: opts.onComputerAction,
    onComputerScreenshot: opts.onComputerScreenshot,
    onComputerSessionState: opts.onComputerSessionState,
    allowedAgents: opts.allowedAgents,
    allowedTools: allowedToolNames,
    loadableTools: getLoadableDirectMainToolNames(effectiveToolMode),
    // Live, not a snapshot: a tool that dispatches other tools has to spend the SAME per-turn
    // budget this loop is spending, or the turn enforces its caps twice over — five delegations
    // by hand and then five more inside a plan, in a turn that advertises five.
    getTurnToolCallCount: (tool: string) => _turnToolCallCounts.get(tool) ?? 0,
    turnStartedAt,
    humanInLoopSteps: opts.humanInLoopSteps,
    autoApprove: opts.autoApprove,
    unattended,
    maxIterationsOverride: opts.maxIterationsOverride,
    turnTimeoutOverrideMs: opts.turnTimeoutOverrideMs,
    onSwarmState: opts.onSwarmState,
    signal,
    _turnDeadlineMs: turnBudget?.deadlineMs,
    // Read when a delegation starts, not when the last tool call returned: a wait inside
    // execute_plan's first step moved the deadline, and its next step was clamped to the old one.
    _liveTurnDeadlineMs: () => turnBudget?.currentDeadlineMs?.() ?? toolContext._turnDeadlineMs,
    _workflowExecutionStack: opts._workflowExecutionStack,
    // The turn's looped delegated runs (delegation-loop-notes.ts), created here so the runs a
    // nested delegation records reach this turn's oversight and artifact gate.
    _turnLoopRuns: [],
    // Always an object, even when no entry point supplied the opening words (a scene template):
    // mid-turn steering is typed by a person on every surface, and is pushed in below.
    turnUserWords: {
      opening: opts.userWords ?? "",
      midTurn: [],
      given: () => ({ earlier: givenBefore(session.getHistory()), documents: buildDirectiveDelegationContext(session.getHistory(), {}).documents }),
    },
    ...(turnEvidence ? { turnEvidence } : {}),
    // Undefined on a turn no agent was named for, and then the context carries no field at all.
    ...(directiveAgent ? { directiveAgent } : {}),
    swarmState: {
      objective: userMessage,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      // Seed from previous turn so retries reuse completed research instead of
      // running the same sub-agent tasks from scratch.
      tasks: carriedSwarmTasks,
    },
  };
  /** The request, with what the person wrote while the turn ran. */
  const personsWords = () => [userMessage, ...(toolContext.turnUserWords?.midTurn ?? [])].join("\n\n");
  /** As they typed it: in userMessage the description of a picture they sent stands in front, with that picture's name. */
  const typedWords = () => [catalogSearchText(userMessage, opts.userWords), ...(toolContext.turnUserWords?.midTurn ?? [])].join("\n\n");
  const declinedFiles = () => turnDeclinedFiles(session.getHistory());
  /** Of the browser, by this turn's agents. */
  const picturesTaken = () => collectTurnAttachments(session).filter(isScreenshot).map(({ relativePath }) => String(relativePath));
  /** The files made, fetched or edited here in this turn: those an agent has on record, and any other that the text names. */
  const writtenHere = (text: string) => {
    const workspacePath = session.getWorkspacePath(), onRecord = filesWrittenIn(session.id, workspacePath);
    return filesNamedAndWrittenSince(workspacePath, turnStartedAt, picturesTaken(), onRecord)([text, ...onRecord].join("\n"));
  };
  const elsewhere = turnElsewhere({
    ctx: toolContext,
    earlier: () => conversationBefore(session.getHistory(), session.getEarlierSummary()),
    // The request nearly whole: what they want made can stand in the middle of a long message.
    personsWords: () => userWordsLines({ opening: catalogSearchText(userMessage, opts.userWords), midTurn: toolContext.turnUserWords?.midTurn ?? [] }, undefined, 12_000).join("\n"),
    workedElsewhere: () => turnWorkedElsewhere(session.getHistory()),
    pictures: () => picturesTaken().length,
    filesWritten: writtenHere,
    filesDeclined: declinedFiles,
    signal,
  });
  // The QA verdict checks the answer against what the user typed this turn, and is told which of its
  // figures a program worked out. The terminal guards are handed the gate as a plain function, so it
  // is bound to this turn's words here, once.
  const runQaDeliveryGateForTurn: TerminalGuardContext["runQaDeliveryGate"] = (
    gateSession, gateProvider, gateSignal, answer, criteria, maxRounds, escalate, requireEvidence, plannedWorkNotRun,
  ) => runQaDeliveryGate(
    gateSession, gateProvider, gateSignal, answer, criteria, maxRounds, escalate, requireEvidence, toolContext.turnUserWords, plannedWorkNotRun, recomputedFigures,
  );
  let turnUsedSwarmTools = false;
  const getTurnSwarmState = (): SwarmState | undefined => selectPersistableSwarmState(
    toolContext.swarmState,
    carriedSwarmTasks,
    carriedSwarmTaskFingerprint,
    turnUsedSwarmTools,
  );

  const totalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let iterationCount = 0;
  /** A specialist's finished text was not sent as the answer, because the file it was wanted for is still to be made. */
  let relayWaitsForFile = false;
  // Per-tool output tracking within this turn — detects stuck loops (same result ≥N times).
  const _recentOutputsByTool = new Map<string, string[]>();
  const _turnToolCallCounts = new Map<string, number>();
  /** Tools whose call was turned away before any effect and so given back its count, once a turn. */
  const _rejectedCallsGivenBack = new Set<string>();
  const _lastToolResultByName = new Map<string, string>();
  const _lastToolCallSig = new Map<string, { args: string; result: string; metadata?: Record<string, unknown>; success?: boolean }>();
  // The retrieval evidence this turn's frames have shown the model, in characters: the turn's
  // retrieval results share one budget (tool-result-format.ts retrievalEvidenceAllowance), a larger
  // one on a turn the user attached a document to (retrievalEvidenceTurnBudget). The excerpts the
  // [DOCUMENT CONTEXT] message carries are counted as shown, so no search shows them again.
  const _turnRetrievalBudget = retrievalEvidenceTurnBudget(documentsAttachedThisTurn);
  const _turnRetrievalShown: RetrievalEvidenceTally = {
    chars: 0,
    ...(_turnRetrievalBudget !== undefined ? { budget: _turnRetrievalBudget } : {}),
    ...(documentContextExcerpts.length > 0
      ? { excerpts: new Map(documentContextExcerpts.map((excerpt) => [excerpt.key, excerpt.chars] as const)) }
      : {}),
  };
  // ...and the workflow-run frames, which share one budget too (workflowRunResultAllowance).
  const _turnWorkflowShown = { chars: 0 };
  const IDENTICAL_OUTPUT_LOOP_THRESHOLD = 3;
  // Iteration-level loop detection — tracks tool-name sets across iterations.
  const _iterationToolSets: string[] = [];
  const ITERATION_LOOP_THRESHOLD = 4;
  // Assistant text repetition detection — catches the LLM re-emitting identical text each iteration.
  let _lastAssistantContent = "";
  // Per-tool consecutive-iteration streak — catches tools re-appearing even when the full set varies.
  const _toolIterationStreak = new Map<string, number>();
  const TOOL_STREAK_THRESHOLD = 3;
  // Consecutive iterations where every tool call was blocked (per-turn limit / not-allowed).
  let _consecutiveFullyBlockedIterations = 0;
  /** Whether nothing but showing on the stage was blocked in them. */
  let _onlyShowsBlocked = false;
  // D16: Consecutive delegation failures — when ≥2, escalate to warden-stop synthesis.
  let _consecutiveDelegationFailures = 0;
  // Max-effort turn oversight (turn-oversight.ts): at `max` the watchdog + final-QA gate
  // are off, so a turn that keeps re-delegating a dying build can churn forever. These
  // track the windowed turn-wide progress sample + whether a corrective redirect has
  // already been injected, so a second stuck window escalates to the never-empty floor.
  let _oversightLastCheckAt = Date.now();
  let _oversightLastSample: TurnProgressSample = { completionTokens: 0, toolCalls: 0, delegations: 0, artifacts: 0, delegationFailures: 0 };
  let _oversightRedirectIssued = false;
  // I8: Reused-delegation counter — `executeDelegationWithFallback` returns
  // metadata.reused=true when a coordinator paraphrases a task whose
  // signature already completed in this session. After 2 reuses in one turn
  // the coordinator is clearly stuck re-asking for finished work; we stop and
  // synthesize from the cached output instead of burning more LLM iterations.
  let _turnReusedDelegationCount = 0;
  const REUSED_DELEGATION_LOOP_THRESHOLD = 2;
  // Per-iteration call-site allowlist under orchestration.stableToolBlock="freeze": the
  // narrowing the wire array used to express, applied where the call is dispatched so the
  // schemas on the wire never move. Undefined = no narrowing for this iteration.
  let iterationToolRestriction: { allowed: Set<string>; reason: "must_orchestrate" | "discovery_withheld" } | undefined;
  // F29: Turn-level scorecard accumulators
  let _turnDelegationCount = 0;
  let _turnShareFindingCount = 0;
  // A step that changes something outside (toolActsOutside) ran this turn and succeeded, called
  // here or run as a plan step. Such a turn is not a tool-free one: its answer reports what the
  // step did. Counted apart from the delegation tally, which also stands for "specialists gathered
  // findings" (the synthesis backstops read it that way). Session 2c2b9e2c (2026-12-21): a plan
  // step made the weekly reminder, the tally stayed 0, so the turn was forced to call a tool again,
  // its confirmation was judged ungrounded, and the auto research handed "Ja, passt so, leg sie
  // bitte an." to mission_coordinator, which made the reminder a second time as a scene and a job.
  let _turnActedOutside = false;
  // A knowledge-base read this turn brought content back (retrievedKnowledgeBaseContent), and the
  // tool-output screen let it through to the model. It grounds a source-sensitive answer the way a
  // research delegation does, so it releases the turn's research requirement; see where
  // requiresDelegatedResearch is read below.
  let _turnRetrievedKnowledgeBaseContent = false;
  // A retrieval tool (isRetrievalEvidenceResult: documents, the knowledge base, RAG, memory, the
  // planning-context pack) came back this turn and reached the model. Such a turn has evidence of its
  // own, and a loop brake on it ends in the synthesis from that evidence, as before (see the loop-brake
  // reroute after the loop).
  let _turnRetrievalReachedModel = false;
  // The page URLs those reads returned (knowledgeBaseSourceUrls). The citation guard keeps an
  // answer's citation of one of them and strips every other URL it cites.
  const _turnKnowledgeBaseSourceUrls = new Set<string>();
  let _forcedSynthesisFired = false;
  // The latest delegation that carried a run record masked figures no tool had returned
  // (agent/delegated-run-record.ts). A later delegation with a record decides again, so a retry
  // whose code printed clears it.
  let _turnDelegatedFiguresUnobserved = false;
  const turnQualitySignals = createTurnQualitySignals();
  const buildCurrentTurnScorecard = (finalAnswerLength: number, finishReason: string, blocked = false) =>
    buildTurnQualityScorecard({
      delegationCount: _turnDelegationCount,
      shareFindingCount: _turnShareFindingCount,
      forcedSynthesisFired: _forcedSynthesisFired,
      wardenFailureCount: _consecutiveDelegationFailures,
      finalAnswerLength,
      toolIterations: iterationCount,
      finishReason,
      blocked,
      artifactCount: collectTurnArtifactAttachments(session).filter((artifact) => artifact["isDirectory"] !== true).length,
      quality: turnQualitySignals,
      delegatedFiguresUnobserved: _turnDelegatedFiguresUnobserved,
    });
  // An early return's scorecard teaches the learning loops as a normal ending's does
  // (finalizeSuccessfulTurn): the loop brake's turn counts against its skills, a relayed deliverable for
  // them. A model or provider error, or an abort, teaches nothing (earlyReturnTeaches).
  const earlyReturnLearning = (output: TurnOutput): TurnOutput => {
    const scorecard = output.qualityScorecard;
    if (scorecard && earlyReturnTeaches(scorecard.finishReason)) {
      recordTurnLearning({
        session,
        qualityScorecard: scorecard,
        finalResponse: output.response,
        iterationCount,
        delegationCount: _turnDelegationCount,
        shareFindingCount: _turnShareFindingCount,
        sharedFindingsThisTurn,
        freshnessSensitive: initialDynamicGuidance?.freshnessSensitive ?? false,
        injectedSkillSlugs,
        heldOutSkillSlugs,
        injectedTrajectoryIdentity: shownTrajectoryIdentity,
        userMessage,
        getTurnSwarmState,
      });
    }
    return output;
  };
  // Final-response QA gate: at most ONE corrective build per turn (shared latch across both
  // finalization paths — normal-stop and forced-terminal).
  let qaCorrectiveBuildUsed = false;
  // At most ONE corrective re-dispatch of the request per turn (runCorrectiveReroute), shared by the
  // loop-brake reroute and the zero-work fabrication guard.
  let correctiveRerouteUsed = false;

  // Dependency carrier for the two bounded corrective bodies (extracted verbatim to
  // ./turn-corrective.ts). Read-only fields are the turn's stable values; the getter
  // callbacks read live mutable/late-bound enclosing state (iterationCount, the chat
  // provider defined later this turn, the shared qaCorrectiveBuildUsed latch, the
  // per-turn delegation counter, the stashed builder spec); the function callbacks are
  // runtime-private helpers/closures the moved bodies still call. The call sites read
  // qaCorrectiveBuildUsed back off the same latch the setter mutates here.
  const correctiveCtx: CorrectiveContext = {
    signal,
    session,
    userMessage,
    deliverableIntent,
    toolContext,
    onStatus: opts.onStatus,
    toolSteps: opts,
    getIterationCount: () => iterationCount,
    getProvider: () => provider,
    getStashedBuilderTaskSpec: () => stashedBuilderTaskSpec,
    getQaCorrectiveBuildUsed: () => qaCorrectiveBuildUsed,
    setQaCorrectiveBuildUsed: (v) => { qaCorrectiveBuildUsed = v; },
    getCorrectiveRerouteUsed: () => correctiveRerouteUsed,
    setCorrectiveRerouteUsed: (v) => { correctiveRerouteUsed = v; },
    incrementDelegationCount: () => { _turnDelegationCount += 1; },
    forceSynthesis,
    selectCorrectiveResumeTarget,
    collectTurnArtifactAttachments,
    extractArtifactsFromMetadata,
    logWarn: (obj, msg) => log.warn(obj, msg),
  };
  // One bounded corrective build for the completion QA gate: when the user asked to BUILD an
  // artifact and none was produced, delegate to the right builder, record the assistant+tool
  // pair so the artifact surfaces as a download, and synthesize a confirmation. Returns the
  // confirmation message if a real artifact was produced, else null (caller keeps its draft).
  const runCorrectiveBuild = (buildContext: string, options?: CorrectiveBuildOptions): Promise<string | null> => runCorrectiveBuildImpl(buildContext, correctiveCtx, options);

  // One bounded corrective RE-ROUTE for the zero-work fabrication guard on NON-artifact
  // requests: the model fabricated a tool-minted deliverable for a question that never
  // asked for an artifact (e.g. a mail/lookup request answered with an invented link).
  // A BUILD TASK would compound the fabrication with a deliverable nobody wanted
  // (session 24826c33: "Schau mal ob ich neue Emails habe" → BUILD TASK → researcher →
  // canned "Der Bau ist fehlgeschlagen"). Instead, re-dispatch the ORIGINAL request once
  // through autonomous delegation (no agentName — bidding/semantic routing picks the
  // specialist, the same path the user's manual follow-up would take) and ship the
  // specialist's answer. Returns the deliverable text, or null when the delegation
  // failed or returned nothing shippable (the caller then sends an honest denial).
  const runCorrectiveReroute = (): Promise<string | null> => runCorrectiveRerouteImpl(correctiveCtx);
  // G33: Collected share_finding texts for trajectory cache write
  const sharedFindingsThisTurn: string[] = [];
  // Phase 3: skills injected into the planner this turn — outcomes recorded at
  // turn end so retrieval reliability is learned (success rate drives ranking).
  let injectedSkillSlugs: string[] = [];
  // Skills that matched this turn but were deliberately held out (not injected)
  // for lift measurement — their outcome is recorded as a baseline at turn end.
  let heldOutSkillSlugs: string[] = [];
  // Shared findings injected into the main LLM context after delegations complete.
  // Populated once after the first delegation tool result arrives so the main
  // orchestrator's final synthesis call sees verified sub-agent findings rather
  // than falling back to training-data hallucinations.
  let _sharedFindingsSystemMessage = "";
  // What stood beside the conversation when the turn began, the person's memory among it: later calls no
  // longer carry it (assembleTurnSystemMessages), but a figure in them can come from there.
  let shownAtTurnStart: LLMMessage[] = [];
  let rememberedAtTurnStart = "";
  const FULLY_BLOCKED_ITERATION_THRESHOLD = 2;
  // Turn routing/enforcement signals (softRouting, must-orchestrate gates, URL-fetch,
  // maintenance) derived to computeTurnEnforcementSignals in turn-setup.ts (god-file
  // seam) — the rationale/audit refs for each flag live there now.
  const {
    softRoutingEnforcement, applyRoutingTone, inWorkflowStep, requiresDelegatedResearch,
    requiresArtifactDelegation, activeMainAssistantToolMode, requiresUrlFetch,
    requiresSwarmMaintenanceDelegation, requiresMaintenanceDelegation,
  } = computeTurnEnforcementSignals({
    effectiveToolMode,
    initialDynamicGuidance,
    channel: session.channel,
    allowedToolNameSet,
    userMessage,
    recentWorkflowAuthoringMaintenanceContext,
    upfrontSourceSensitive,
  });
  let delegatedResearchRetryUsed = false;
  let delegatedResearchEnforcementPrompt = "";
  // Whether the agent the user directed this turn to (directiveAgent) has run: set from a tool
  // RESULT that shows the agent ran (directive-agent.ts). The delegation tally this used to read is
  // kept on the request, so a delegation the runtime or the tool turned away (unparseable
  // arguments, another agent outside the grant, an ephemeral agent refused before it ran) released
  // the directive and the orchestrator answered itself. The agent called by its own name as a tool
  // ran without counting, so the model's finished answer was then rewritten into a second
  // delegation; the synthesis-required guard rejected it, and the turn shipped a forced partial
  // answer (review of 75aa697/3842498, 2026-10-08).
  let directiveAgentRan = false;
  // The agents of a workflow step's pipeline (opts._workflowStepPipeline) whose delegations returned this
  // turn, read from the results the way directiveAgentRan is. Empty, and never written, on any other turn.
  const workflowStepPipeline = opts._workflowStepPipeline ?? [];
  const workflowStepAgentsReturned = new Set<string>();
  // This turn's document excerpts for the delegation the runtime dispatched itself, keyed by that
  // call's id: handed to it beside its arguments when it runs (ToolContext.delegationDocuments).
  let runtimeDispatchDocuments: { toolCallId: string; documents: string } | undefined;
  // The delegation to the calculator that replaced a draft (agent/calculation-guard.ts), by its
  // call's id. Once a turn: what an answer still adds to it is worked out beside it (calculation-recheck.ts).
  let calculationDispatchId: string | undefined;
  // That draft: the answer after all when the calculation fails or nothing can be written from it any
  // more, with a note that says so. Given up once the model has answered again, or was told more.
  let calculationHeldDraft: string | undefined;
  // Set with it when the draft rests on an earlier calculation: only what it adds to that is in doubt.
  let calculationHeldRecheck: { recheck: RecheckOutcome | undefined } | undefined;
  // What the calculator returned for it.
  let calculationReturned: string | undefined;
  // The figures the draft adds to a calculation and a program worked out again, for the QA verdict: no
  // tool result states them (qa-source-block.ts).
  let recomputedFigures: PlacedFigure[] = [];
  // Delegations to the calculator, the model's own among them. They bring no fact into the turn, so
  // they are not the research or the build it owes (delegatedBeyondCalculation).
  let _turnCalculatorDelegations = 0;
  const delegatedBeyondCalculation = (): boolean => _turnDelegationCount > _turnCalculatorDelegations;
  /** Whether a delegation to the calculator would still run: one call past a limit ends the turn with a stop
   *  message in place of an answer. */
  const calculatorMayRun = (): boolean => mayDelegateTo(toolContext, CALCULATOR_AGENT)
    && (_turnToolCallCounts.get("delegate_to_agent") ?? 0) < (getPerTurnToolCallLimit("delegate_to_agent") ?? Number.POSITIVE_INFINITY);
  let maintenanceDelegationRetryUsed = false;
  let maintenanceMisrouteRetryUsed = false;
  let maintenanceDelegationEnforcementPrompt = "";
  let unresolvedDelegationContinuationRetryUsed = false;
  let unresolvedDelegationEnforcementPrompt = "";
  // Synthesis-required-after-junk recovery retry. The synthesis-required
  // guardrail rejects further tool calls once a forced-synthesis nudge is in
  // history — the right behavior when the prior delegation actually returned
  // substantial evidence. But when the prior delegation TIMED OUT and what
  // the model received was a truncated stub, the model's recovery delegation
  // is correct: there is nothing useful to synthesize from. Allow ONE such
  // recovery retry per turn (Fix 3).
  let synthesisRequiredRecoveryRetryUsed = false;
  let synthesisRequiredBuilderBuildUsed = false;
  const isWorkflowExecutionTurn = session.channel === "workflow" || (opts._workflowExecutionStack?.length ?? 0) > 0;
  const workflowCatalogSuppressedForMaintenance = Boolean(
    initialDynamicGuidance?.swarmMaintenanceSensitive || recentWorkflowAuthoringMaintenanceContext,
  );
  const workflowCatalogGuidance = !isWorkflowExecutionTurn && !workflowCatalogSuppressedForMaintenance && workflowCatalogSignal.required
    ? buildWorkflowCatalogGuidance(workflowCatalogSignal)
    : "";
  const approvedRunCandidateGuidance = !isWorkflowExecutionTurn && approvedRunCandidateFollowUp
    ? buildApprovedRunCandidateGuidance(approvedRunCandidateFollowUp)
    : "";
  const workflowCatalogRequired = Boolean(
    (allowedToolNameSet.has("search_workflows") || allowedToolNameSet.has("run_workflow"))
    && !isWorkflowExecutionTurn
    && !initialDynamicGuidance?.pentestMethodologySensitive
    && !workflowCatalogSuppressedForMaintenance
    && workflowCatalogSignal.required
    // Uncertain matches advise the model to ASK the user; they do NOT enforce
    // that a workflow tool must be called this turn.
    && workflowCatalogSignal.reason !== "uncertain_match",
  );
  let workflowCatalogRetryUsed = false;
  let workflowCatalogEnforcementPrompt = "";
  // Seed from history: if the previous turn already ran search_workflows / run_workflow in this
  // session, skip the catalog-check enforcement on the follow-up turn (e.g. "try again").
  // We only look in messages that belong to the immediately prior completed turn — between the
  // second-to-last user message and the current (most recent) user message.
  const workflowCatalogAttemptedInPriorTurn = (() => {
    if (!workflowCatalogRequired) return false;
    const hist = session.getHistory();
    let foundCurrentUser = false;
    for (let i = hist.length - 1; i >= Math.max(0, hist.length - 40); i--) {
      const msg = hist[i];
      if (msg && startsTurn(msg)) {
        if (!foundCurrentUser) { foundCurrentUser = true; continue; }
        // Reached the start of the prior turn — stop here
        break;
      }
      if (msg?.role === "assistant" && Array.isArray(msg.tool_calls)) {
        if (msg.tool_calls.some((tc) => isWorkflowCatalogToolName(tc.function.name))) {
          return true;
        }
      }
    }
    return false;
  })();
  let workflowCatalogAttemptedThisTurn = workflowCatalogAttemptedInPriorTurn;
  let workflowExecutionRetryUsed = false;
  let workflowExecutionForceUsed = false;
  let workflowRedirectUsed = false;
  let workflowExecutionCorrectionRetryUsed = false;
  let workflowExecutionEnforcementPrompt = "";
  let approvedRunCandidateRetryUsed = false;
  let approvedRunCandidateEnforcementPrompt = "";
  let workflowSearchMatches: WorkflowCatalogMatch[] = [];
  let workflowRunCompletedThisTurn = false;
  // Track the most recent assistant text content that we suppressed because
  // the model emitted it alongside (rejected-or-not) tool calls.  When the
  // turn ends in a give-up state (synthesis loop, all tool calls blocked,
  // max iterations) AND the synthesis call itself comes back empty / short,
  // the suppressed text is still the closest thing we have to a real
  // answer the model wrote — better than the 73-char apology that
  // operators have been reporting.
  let lastSuppressedAssistantText: string | null = null;
  let pendingSearchAgentSuggestion: { agentName: string; query?: string; fallbackAgents?: string[] } | undefined;
  let searchAgentsNoMatchCount = 0;
  let requiredResearchFallbackRoute: RequiredResearchFallbackRoute | null = null;
  let searchAgentsNoMatchFallbackPrompt = "";
  // Reasoning controls: an explicit per-message thinking toggle wins; otherwise the
  // active effort profile drives enableThinking + reasoningEffort for this turn.
  const turnEffortProfile = currentEffortProfile();
  const turnThinking = opts.enableThinking ?? turnEffortProfile?.enableThinking;
  const turnReasoningEffort = turnEffortProfile?.reasoningEffort;
  const turnModelOverride = {
    ...(turnThinking !== undefined ? { enableThinking: turnThinking } : {}),
    ...(turnReasoningEffort !== undefined ? { reasoningEffort: turnReasoningEffort } : {}),
  };
  const provider = (turnThinking !== undefined || turnReasoningEffort !== undefined)
    ? getChatProviderWithOverride(turnModelOverride)
    : getChatProvider();
  // The orchestrator's OWN merged model config — the exact input the two lines above build
  // `provider` from (the main assistant has no model block of its own; agents.defaults.model IS
  // its config), with this turn's effort overlay and the active preset applied. Tier-shaped calls
  // below fall back to THIS config with tierModelDefaults laid over it when the tier ladder
  // returns null, instead of borrowing `provider` — which is the thinking-ON orchestrator.
  // getChatProviderForTier returns null whenever a model preset is active, so under the
  // dashboard's Claude preset that fallback is the ONLY path a judge/synthesis call takes.
  const orchestratorModelConfig = applyActiveModelPreset(
    { ...getConfig().agents.defaults.model, ...turnModelOverride },
    getConfig(),
  );
  // Built at most once per TURN. The oversight judge below runs inside the tool-iteration
  // loop, and every construction walks resolveProviderChain and returns a fresh
  // FailoverChatProvider with its circuit state closed — so a primary that is down would be
  // re-tried in full by each verdict instead of once (the same per-call cost that made the
  // tier ladder's model-preset branch untenable; see providers/index.ts).
  let routingTierProviderMemo: ChatProvider | undefined;
  const routingTierProvider = (): ChatProvider => (routingTierProviderMemo ??= (
    getChatProviderForTier("routing")
    ?? createChatProvider({ ...orchestratorModelConfig, ...tierModelDefaults("routing") })
  ));
  // Tool development sessions have no iteration cap — they use convergence-based completion
  // and lease/heartbeat oversight via the tool-dev-warden instead.
  const isToolDevSession = !!opts._toolDevSessionId;
  const maxToolIterations = isToolDevSession
    ? Number.MAX_SAFE_INTEGER
    : (opts.maxIterationsOverride === 0
        ? Number.MAX_SAFE_INTEGER
        : (opts.maxIterationsOverride ?? effectiveOrchestratorMaxToolIterations() ?? getConfig().agents.maxToolIterations ?? DEFAULT_MAX_TOOL_ITERATIONS));
  // Lean, droppable effort prompt-chunk (high/max tiers) — nudges the model toward
  // depth/completeness for the whole turn. Empty for low/medium.
  const effortPromptAddendum = currentEffortProfile()?.promptAddendum ?? "";
  const limitTerminalSynthesisInstruction =
    "You have reached the tool-call limit for this turn. Using ONLY the information gathered in the tool results above, write a complete, useful response to the original request. Do NOT call any more tools. If data is incomplete, acknowledge it and provide the best answer possible with what you have.";
  let terminalSynthesisInstruction = limitTerminalSynthesisInstruction;
  let terminalFinishReason = "max_tool_iterations";
  // The terminal instruction in force is the one for a turn whose deliverables are attached files
  // (set where a tool call after [SYNTHESIS REQUIRED] is turned away). Read by the evidence backstop.
  let terminalInstructionNamesAttachedFiles = false;
  // The turn ended at a calculation that could not run any more. Its results stand in the history and
  // answer nothing yet: the model writes the answer, however short, and says what is missing.
  let endedWithoutCalculation = false;
  // Which loop brake ended the loop, when one did: the one-tool streak or every call blocked. Read by
  // the loop-brake reroute after the loop.
  let loopBrakeExit: "tool_streak_across_iterations" | "all_tool_calls_blocked" | undefined;
  // A scene or job step's turn that ran into a loop brake, or out of iterations, having delegated
  // nothing, gets its start directive once more and one more go (workflowStepStartBackstop below).
  // The ceiling is raised for that one iteration only; on every other turn it is maxToolIterations.
  let iterationCeiling = maxToolIterations;
  let workflowStepStartBackstopUsed = false;
  /**
   * Whether the turn goes on instead of ending at `exit`: true once, on a step's turn whose pipeline
   * is non-empty and that has delegated nothing, after putting the [WORKFLOW STEP] directive in its
   * history. Its tail already carries the directive, and a model that searched for the workflow it
   * is running ignored it (E2E 2026-10-10: three search_tools calls, then the brake). Without this,
   * the forced synthesis wrote the step's result from nothing and the workflow was blocked for
   * running no specialist.
   */
  const workflowStepStartBackstop = (exit: string): boolean => {
    if (
      workflowStepStartBackstopUsed
      || workflowStepPipeline.length === 0
      || _turnDelegationCount > 0
      || workflowRunCompletedThisTurn
      || signal.aborted
    ) return false;
    workflowStepStartBackstopUsed = true;
    iterationCeiling = Math.max(iterationCeiling, iterationCount + 1);
    session.addMessage({ role: "system", content: renderWorkflowStepStartDirective(workflowStepPipeline) });
    logAudit("guardrail_flagged", {
      type: "workflow_step_start_backstop",
      exit,
      iteration: iterationCount,
      pipeline: workflowStepPipeline,
    }, { sessionId: session.id, channel: session.channel, severity: "warn" });
    return true;
  };
  // A LOOP BRAKE DOES NOT END A PLAN THAT STILL HAS SPECIALIST STEPS TO RUN (session 7afef123,
  // 2026-12-05). The plan's first step was the orchestrator's own: read the attached plan with
  // search_documents. A consistency check (quality_supervisor) and a web check (researcher) waited
  // on it. The orchestrator searched for three rounds and never called execute_plan({completed:
  // ["s1"]}); the streak brake forced the answer, neither specialist ran, and the answer called the
  // plan "verified". At the brake, when the plan recorded this turn has steps that would dispatch
  // once the orchestrator's own steps count as done (planContinuationAfterLoopBrake), the next
  // iteration is that execute_plan call, made by the runtime instead of the model, and the turn goes
  // on with the plan's report in front of it. The dispatched steps get what the turn has read from
  // the documents beside their task (turnDocumentEvidence): the orchestrator's step was the reading,
  // and a specialist does not see the conversation. Once a turn, and not for a brake on the plan
  // tools themselves.
  let planContinuationAtBrakeUsed = false;
  let pendingRuntimeCall: { id: string; name: string; arguments: Record<string, unknown> } | undefined;
  // ...and an answer the runtime already holds is the next iteration's response the same way.
  let pendingRuntimeAnswer: string | undefined;
  let planContinuationDocuments: { toolCallId: string; documents: string } | undefined;
  /** What is said under the held draft: what the last calculation returned, or what is not calculated in it. */
  const heldDraftNoted = (draft: string): string => (calculationHeldRecheck && calculationReturned === undefined
    ? withEstimatedNote(draft, calculationHeldRecheck.recheck)
    : withUncalculatedNote(draft, calculationReturned));
  /** The held draft as the turn's answer, where the model call that was to replace it cannot be made. */
  const releaseHeldDraft = (draft: string, finishReason: string, error?: unknown): TurnOutput => {
    const finalResponse = heldDraftNoted(sanitizeUserFacingAssistantResponse(draft, iterationCount) || draft);
    persistAssistantTurnState(session, finalResponse, getTurnSwarmState());
    if (opts.onChunk) opts.onChunk(finalResponse);
    logAudit("guardrail_flagged", {
      type: "calculation_held_draft_released",
      finishReason,
      calculated: calculationReturned !== undefined,
      ...(error === undefined ? {} : { error: String(error).slice(0, 300) }),
    }, { sessionId: session.id, channel: session.channel, severity: "warn" });
    const performance = buildTurnPerformanceMetrics({
      turnStartedAt, firstModelResponseMs, llmCalls, llmTimeMs, toolCallsRequested,
      toolExecutionTimeMs, lastPromptMetrics, completionChars: finalResponse.length,
      finishReason, blocked: false, toolIterations: iterationCount,
    });
    logAudit("turn_performance", { ...performance, usage: totalUsage }, { sessionId: session.id, channel: session.channel, severity: "info" });
    logAudit("message_sent", { length: finalResponse.length, toolCalls: iterationCount, usage: totalUsage, performance }, { sessionId: session.id, channel: session.channel, severity: "info" });
    return earlyReturnLearning({
      response: finalResponse, toolCallsExecuted: iterationCount,
      guardrailEvents, usage: totalUsage, blocked: false,
      swarmState: getTurnSwarmState(), performance,
      qualityScorecard: buildCurrentTurnScorecard(finalResponse.length, finishReason),
    });
  };
  const planContinuationAtBrake = async (exit: string, loopedTools: readonly string[]): Promise<boolean> => {
    if (
      planContinuationAtBrakeUsed
      || signal.aborted
      || longRunningGenerationManager.isStopRequested(session.id)
      || !allowedToolNameSet.has("execute_plan")
      || loopedTools.some((tool) => tool === "execute_plan" || tool === "record_plan")
    ) return false;
    const plan = await loadTurnPlan(session.id);
    if (!plan) return false;
    const recordedAt = Date.parse(plan.createdAt);
    if (!Number.isFinite(recordedAt) || recordedAt < turnStartedAt) return false;
    const { planContinuationAfterLoopBrake } = await import("../tools/plan-executor.js");
    const continuation = planContinuationAfterLoopBrake(plan);
    if (!continuation) return false;
    planContinuationAtBrakeUsed = true;
    const id = `plan_continuation_${randomUUID()}`;
    pendingRuntimeCall = {
      id,
      name: "execute_plan",
      arguments: continuation.completed.length > 0 ? { completed: continuation.completed } : {},
    };
    const documents = turnDocumentEvidence(session.getHistory());
    planContinuationDocuments = documents ? { toolCallId: id, documents } : undefined;
    // One iteration for the dispatch and one for the answer from its report, even at the cap.
    iterationCeiling = Math.max(iterationCeiling, iterationCount + 2);
    _toolIterationStreak.clear();
    _iterationToolSets.length = 0;
    logAudit("guardrail_flagged", {
      type: "plan_continued_at_loop_brake",
      exit,
      loopedTools: [...loopedTools],
      completed: continuation.completed,
      dispatched: continuation.dispatched,
      documentEvidenceChars: documents?.length ?? 0,
      iteration: iterationCount,
    }, { sessionId: session.id, channel: session.channel, severity: "warn" });
    guardrailEvents.push({ type: "guardrail_flagged", details: `plan_continued_at_loop_brake:${continuation.dispatched.join(",")}` });
    return true;
  };
  // ── G33: Trajectory cache lookup ─────────────────────────────────────────
  // Cached-trajectory injection (semantic recent-query reuse) lifted to
  // lookupTrajectoryInjection in turn-setup.ts (god-file seam).
  const { trajectoryInjectionContext, injectedTrajectoryIdentity } = await lookupTrajectoryInjection({
    userMessage,
    workspacePath: session.getWorkspacePath(),
    freshnessSensitive: initialDynamicGuidance?.freshnessSensitive ?? false,
    sessionId: session.id,
    channel: session.channel,
  });
  // The cached trajectory the model was actually SHOWN — set from the first prompt assembly, which
  // may have dropped it to fit the budget. Only a shown entry is scored "used" or invalidated by
  // this turn's outcome (turn-success-finalize.ts): crediting or blaming one the model never saw
  // taught the cache about turns it took no part in (finding 2026-10-05).
  let shownTrajectoryIdentity: typeof injectedTrajectoryIdentity = null;

  // ── Main agent loop ───────────────────────────────────────────────────────
  while (iterationCount < iterationCeiling || workflowStepStartBackstop("max_tool_iterations")) {
    if (signal.aborted) {
      // Only synthesize when the INTERNAL timeout fired — not when the caller (WS) disconnected.
      // Synthesising after a WS close wastes LLM budget: the result can never be delivered.
      const wasInternalTimeout = timeoutSignal.aborted;
      if (wasInternalTimeout && calculationHeldDraft !== undefined) return releaseHeldDraft(calculationHeldDraft, "aborted_held_draft");
      if (wasInternalTimeout && iterationCount > 0) {
        const synthesized = await forceSynthesis(
          session, provider, signal,
          "The request timed out mid-turn. Using ONLY the tool results gathered so far, write the most useful partial response you can. Be explicit about what was completed and what was not.",
        );
        if (synthesized) {
          // This early-return timeout path does NOT reach applyTerminalResponseGuards below, so a
          // from-memory partial can ship fabricated "verified against sources" specifics unchecked
          // (session e3cf6c22). The timeout firing is itself proof the work is incomplete/unverified —
          // stamp it honestly, unconditionally (structural, no topic/keyword matching).
          const cleaned = sanitizeUserFacingAssistantResponse(synthesized, iterationCount) || synthesized;
          const finalResponse = prependTurnIncompleteCaveat(cleaned);
          persistAssistantTurnState(session, finalResponse, getTurnSwarmState());
          if (opts.onChunk) opts.onChunk(finalResponse);
          const performance = buildTurnPerformanceMetrics({
            turnStartedAt, firstModelResponseMs, llmCalls, llmTimeMs, toolCallsRequested,
            toolExecutionTimeMs, lastPromptMetrics, completionChars: finalResponse.length,
            finishReason: "aborted_synthesized", blocked: false, toolIterations: iterationCount,
          });
          // Truthful scorecard: without this, the outer fallback fabricates zeroed
          // counters and a 'completed' classification for a timed-out partial turn.
          _forcedSynthesisFired = true;
          return earlyReturnLearning({
            response: finalResponse, toolCallsExecuted: iterationCount,
            guardrailEvents, usage: totalUsage, blocked: false,
            swarmState: getTurnSwarmState(), performance,
            qualityScorecard: buildCurrentTurnScorecard(finalResponse.length, "aborted_synthesized"),
          });
        }
      }
      return blocked(
        "Request cancelled or timed out",
        getTurnSwarmState(),
        buildTurnPerformanceMetrics({
          turnStartedAt,
          firstModelResponseMs,
          llmCalls,
          llmTimeMs,
          toolCallsRequested,
          toolExecutionTimeMs,
          lastPromptMetrics,
          completionChars: 0,
          finishReason: "aborted",
          blocked: true,
          toolIterations: iterationCount,
        }),
      );
    }

    // Mid-turn user steering: fold any messages the user sent WHILE this turn
    // has been running into the conversation as authoritative guidance before the
    // next model call, so they redirect the remaining work without aborting (Stop
    // is the abort path). Drains the per-turn queue. Iteration 0 drains too: the
    // prep phases before the first model call take long enough for a message to
    // arrive, and the gateway opens the queue before the turn starts. Opt-out via
    // orchestration.midTurnSteering.
    if (getConfig().orchestration?.midTurnSteering ?? true) {
      const steering = turnSteeringManager.drain(session.id, opts.steeringToken).map(({ id, text }) => ({ id, text }));
      if (steering.length > 0) {
        // The answer the runtime was about to give does not know of this message. It stays in the
        // transcript as the part before it, as after a polish cut short, and the model goes on from there.
        if (pendingRuntimeAnswer !== undefined) {
          session.addMessage({ role: "assistant", content: pendingRuntimeAnswer });
          pendingRuntimeAnswer = undefined;
        }
        calculationHeldDraft = undefined;
        const texts = steering.map((entry) => entry.text);
        const joined = texts.map((s) => `- ${s}`).join("\n");
        session.addMessage({
          role: "user",
          content: STEERING_PREFIX + " The user added the following while you were working. "
            + "Take it into account in the REMAINING steps of this turn: adjust course, drop now-irrelevant work, and prioritise it. "
            + "Do not restart from scratch or re-do already-completed steps.\n" + joined,
          // Injected INSIDE the turn: every "current turn" reader keys on user messages WITHOUT
          // this marker (agent/turn-boundary.ts), so steering does not cut the turn in two. The
          // person's own messages ride along, so the transcript shows what they wrote, not the
          // instructions around it.
          metadata: {
            [MID_TURN_USER_MESSAGE_METADATA]: true,
            [MID_TURN_SOURCE_METADATA]: "user",
            [STEERING_METADATA]: steering,
          },
        });
        const at = session.getHistory().at(-1)?.timestamp ?? new Date().toISOString();
        // The orchestrator reads this from history; a specialist it delegates to afterwards has no
        // history, so it gets the same words through the tool context.
        toolContext.turnUserWords?.midTurn.push(...texts);
        logAudit("turn_steering_injected", {
          count: steering.length,
          iteration: iterationCount,
        }, { sessionId: session.id, channel: session.channel, severity: "info" });
        // Which messages were taken, and when, BEFORE the status: the client splits the running
        // answer at this point, and the status line then lands on the part that follows.
        opts.onSteeringConsumed?.({ messages: steering, iteration: iterationCount, at });
        opts.onStatus?.({ phase: "steering", message: localizedFixedText(TURN_STATUS.steering), iteration: iterationCount });
      }
    }

    // Max-effort turn oversight: at `max` agents run unbounded with the final-QA gate +
    // never-empty watchdog OFF, so a turn that keeps re-delegating a dying build can churn
    // for minutes and deliver nothing. Once per window, sample the WHOLE turn's forward
    // progress; if it is churning/stalled, ask a small bounded oversight agent for a
    // verdict + ONE corrective directive. `redirect` injects the directive so the turn
    // re-plans (e.g. resume a truncated partial via append); a second stuck window — or a
    // `stuck` verdict — forces the best-available delivery so max ALWAYS finishes. Gated,
    // max-only, fail-open (any judge error leaves the run untouched).
    if (
      currentEffortTier() === "max"
      && effectiveOrchestration().maxEffortTurnOversight === true
      && iterationCount > 0
      && Date.now() - _oversightLastCheckAt >= TURN_OVERSIGHT_CHECK_INTERVAL_MS
    ) {
      _oversightLastCheckAt = Date.now();
      const turnArtifacts = collectTurnArtifactAttachments(session);
      const curSample: TurnProgressSample = {
        completionTokens: totalUsage.completionTokens,
        toolCalls: toolCallsRequested,
        delegations: _turnDelegationCount,
        artifacts: turnArtifacts.length,
        delegationFailures: _consecutiveDelegationFailures,
        // C5' (e): a looped partial is churn, though it arrives as a successful delegation.
        ...(effectiveOrchestration().loopAwareDelegation === true
          ? { loopedPartials: countLoopedPartials(toolContext._turnLoopRuns) }
          : {}),
      };
      const progressSignal = classifyTurnProgress(_oversightLastSample, curSample);
      _oversightLastSample = curSample;
      if (progressSignal !== "progressing") {
        const wsRoot = typeof toolContext.workspacePath === "string" ? toolContext.workspacePath : "";
        const artifactState = turnArtifacts.length === 0
          ? "no artifacts produced yet"
          : turnArtifacts.map((a) => {
              const rel = typeof a["relativePath"] === "string" ? a["relativePath"] : "";
              const name = rel || (typeof a["filename"] === "string" ? a["filename"] : "artifact");
              const trunc = wsRoot && rel ? artifactFileLooksTruncated({ path: join(wsRoot, rel), filename: rel }) : null;
              return `${name}${trunc ? " (appears truncated/incomplete)" : ""}`;
            }).join(", ");
        // Last failure reason, if any — the most recent tool result that reads as an error.
        let lastFailure: string | undefined;
        const hist = session.getHistory();
        for (let i = hist.length - 1, scanned = 0; i >= 0 && scanned < 12; i--, scanned++) {
          const m = hist[i] as unknown as { role: string; content?: unknown };
          if (m.role !== "tool" || typeof m.content !== "string") continue;
          if (/\b(error|failed|interrupted|timed out|cancelled)\b/i.test(m.content)) {
            lastFailure = m.content.slice(0, 400);
            break;
          }
        }
        const oversightPlan = await loadTurnPlan(session.id);
        const recentActivity = [
          _lastAssistantContent.trim() ? `Latest orchestrator output:\n${_lastAssistantContent.slice(0, 1000)}` : "",
          _iterationToolSets.length ? `Recent tool calls by iteration: ${_iterationToolSets.slice(-6).join(" | ")}` : "",
          `Delegations dispatched: ${_turnDelegationCount}; consecutive delegation failures: ${_consecutiveDelegationFailures}`,
        ].filter(Boolean).join("\n\n") || "(no orchestrator output or tool calls yet)";
        let oversight = { verdict: "on_track" as "on_track" | "stuck" | "redirect", directive: "", reason: "" };
        try {
          // A progress verdict is a routing-shaped call: read the activity, answer
          // on_track/stuck/redirect. `?? provider` ran it on the orchestrator itself, thinking ON
          // — the same shape the sub-agent progress judge was fixed for. With no routing tier
          // (and there is none under an active model preset) it now builds from the
          // orchestrator's own merged config with the routing tier's thinking-off controls over
          // it, so the verdict costs a verdict rather than a reasoning pass mid-turn.
          const oversightResp = await runWithCallAttribution({ callSite: "routing_tier", agentName: "turn_oversight" }, () => routingTierProvider().complete(
            buildTurnOversightPrompt({
              objective: oversightPlan?.objective?.trim() || userMessage,
              ...(oversightPlan?.acceptanceCriteria?.length ? { acceptanceCriteria: oversightPlan.acceptanceCriteria } : {}),
              recentActivity,
              artifactState,
              ...(lastFailure ? { lastFailure } : {}),
              signal: progressSignal,
            }),
            [],
            signal,
          ));
          // Labelled like the other routing-tier verdicts (review of the thinking-off verdicts, D4).
          oversight = parseTurnOversightVerdict(oversightResp.content);
        } catch {
          // fail-open: an oversight error must never derail a healthy run.
        }
        if (oversight.verdict === "redirect" && oversight.directive && !_oversightRedirectIssued) {
          // RE-PLAN: inject ONE corrective directive and let the turn try again.
          _oversightRedirectIssued = true;
          session.addMessage({
            role: "user",
            content: "[OVERSIGHT — max-effort progress check] A progress monitor judged this turn is not converging on the deliverable. "
              + "Apply this correction in your NEXT step — do NOT restart from scratch or re-do finished work:\n" + oversight.directive,
            // User-role for the model, but not the person's words: the transcript leaves it out.
            metadata: { [MID_TURN_USER_MESSAGE_METADATA]: true, [MID_TURN_SOURCE_METADATA]: "oversight" },
          });
          logAudit("turn_oversight_redirected", {
            iteration: iterationCount,
            signal: progressSignal,
            reason: oversight.reason,
            directive: oversight.directive.slice(0, 300),
          }, { sessionId: session.id, channel: session.channel, severity: "warn" });
          opts.onStatus?.({
            phase: "oversight",
            message: localizedFixedText({
              de: "Fortschritts-Check: Ich korrigiere den Kurs, um den Auftrag noch abzuschließen.",
              en: "Progress check: correcting course to still finish the task.",
            }),
            iteration: iterationCount,
          });
        } else if (oversight.verdict !== "on_track") {
          // STUCK, or a redirect was already tried and the turn is STILL not progressing →
          // never-empty floor: deliver the best result obtainable from what already exists.
          logAudit("turn_oversight_floor", {
            iteration: iterationCount,
            signal: progressSignal,
            verdict: oversight.verdict,
            reason: oversight.reason,
            redirectAlreadyTried: _oversightRedirectIssued,
            artifacts: turnArtifacts.length,
          }, { sessionId: session.id, channel: session.channel, severity: "warn" });
          const synthesized = await forceSynthesis(
            session, provider, signal,
            "A progress monitor determined this max-effort turn can no longer make progress. "
            + `Using ONLY what has already been gathered and any files already produced this turn, deliver the most complete, useful result you can NOW, ${IN_REPLY_LANGUAGE}. `
            + "If a file was produced but is incomplete, say so plainly and give its path. Be explicit about what is done and what is not. Do NOT paste large code blocks.",
          );
          if (synthesized) {
            // Same guard-bypass hole as the timeout path: this early return does NOT reach
            // applyTerminalResponseGuards, so a stuck-turn from-memory synthesis could ship fabricated
            // "verified" specifics. The forced floor delivery is itself proof the work is incomplete —
            // stamp it honestly (cause-neutral caveat, structural).
            const cleaned = sanitizeUserFacingAssistantResponse(synthesized, iterationCount) || synthesized;
            const finalResponse = prependTurnIncompleteCaveat(cleaned);
            persistAssistantTurnState(session, finalResponse, getTurnSwarmState());
            if (opts.onChunk) opts.onChunk(finalResponse);
            const performance = buildTurnPerformanceMetrics({
              turnStartedAt, firstModelResponseMs, llmCalls, llmTimeMs, toolCallsRequested,
              toolExecutionTimeMs, lastPromptMetrics, completionChars: finalResponse.length,
              finishReason: "oversight_floor_synthesized", blocked: false, toolIterations: iterationCount,
            });
            // Truthful scorecard for the floor delivery (see the timeout path above).
            _forcedSynthesisFired = true;
            return earlyReturnLearning({
              response: finalResponse, toolCallsExecuted: iterationCount,
              guardrailEvents, usage: totalUsage, blocked: false,
              swarmState: getTurnSwarmState(), performance,
              qualityScorecard: buildCurrentTurnScorecard(finalResponse.length, "oversight_floor_synthesized"),
            });
          }
          // Synthesis came back empty — fall through and keep looping (never worse than today).
        }
      }
    }

    const directiveAgentPending = directiveAgent !== undefined && !directiveAgentRan;
    const {
      messages,
      collapsedHistory,
      dynamicGuidance,
      lastPromptMetrics: assembledPromptMetrics,
      injectedSkillSlugs: assembledInjectedSkillSlugs,
      heldOutSkillSlugs: assembledHeldOutSkillSlugs,
      trajectoryShown,
      planFirstPending,
    } = await assembleTurnSystemMessages({
      session,
      iterationCount,
      userMessage,
      allowedAgents: opts.allowedAgents,
      ...(startedDiscoveryPrefetch ? { startedDiscoveryPrefetch } : {}),
      initialDynamicGuidance,
      documentRagFoundDocs,
      trajectoryInjectionContext,
      sharedFindingsSystemMessage: _sharedFindingsSystemMessage,
      priorEvidenceFollowUpPrompt,
      sessionEvidenceReuseNudge,
      effortPromptAddendum,
      workflowCatalogGuidance,
      approvedRunCandidateGuidance,
      delegatedResearchEnforcementPrompt,
      searchAgentsNoMatchFallbackPrompt,
      maintenanceDelegationEnforcementPrompt,
      unresolvedDelegationEnforcementPrompt,
      workflowCatalogEnforcementPrompt,
      approvedRunCandidateEnforcementPrompt,
      workflowExecutionEnforcementPrompt,
      directiveAgentPrompt: directiveAgentPending ? buildDirectiveAgentPrompt(directiveAgent) : "",
      // A step's turn is told to start its pipeline until one of the pipeline's agents has returned:
      // the pipeline otherwise acted only after a delegation, and the turn made none (E2E 2026-10-10).
      workflowStepStartPrompt: workflowStepPipeline.length > 0 && workflowStepAgentsReturned.size === 0
        ? renderWorkflowStepStartDirective(workflowStepPipeline)
        : "",
      workflowSearchOffered: allowedToolNameSet.has("search_workflows"),
      turnToolCallCounts: _turnToolCallCounts,
      turnDelegationCount: _turnDelegationCount,
      injectedSkillSlugs,
      heldOutSkillSlugs,
      applyRoutingTone,
      buildTemporalContextPrompt,
      lastPromptMetrics,
    });
    // Re-bind the loop-mutable outer state from the assembly result: the prompt
    // metrics and skill slugs the loop reads on later iterations / later in this
    // iteration (skill-stickiness audit, prompt-size scorecard).
    lastPromptMetrics = assembledPromptMetrics;
    injectedSkillSlugs = assembledInjectedSkillSlugs;
    heldOutSkillSlugs = assembledHeldOutSkillSlugs;
    if (iterationCount === 0 && trajectoryShown) shownTrajectoryIdentity = injectedTrajectoryIdentity;
    if (iterationCount === 0) {
      shownAtTurnStart = messages.slice(1).filter(({ role }) => role === "system");
      rememberedAtTurnStart = durableFactsOf(session);
    }

    if (iterationCount === 0 && dynamicGuidance) {
      logAudit("turn_guidance_applied", {
        sourceSensitive: dynamicGuidance.sourceSensitive,
        freshnessSensitive: dynamicGuidance.freshnessSensitive,
      }, { sessionId: session.id, severity: "info" });
    } else if (iterationCount === 0 && priorEvidenceFollowUpPrompt) {
      logAudit("turn_guidance_applied", {
        sourceSensitive: false,
        freshnessSensitive: false,
        reusedPriorDelegatedEvidence: true,
        originalSourceSensitive: detectedDynamicGuidance?.sourceSensitive ?? false,
      }, { sessionId: session.id, severity: "info" });
    }

    // The intent readout's verdict for the --auto arms (autonomousArtifactBuild below), awaited
    // once, on the first iteration it is pending. It is timed as its own phase, and awaited
    // here, before llmStartedAt, because turn_performance counts a phase outside llmTimeMs: awaited
    // inside the call's window, the same seconds were counted in both, and a slow turn's SLO alert
    // named the model and this wait for one stretch of wall-clock.
    if (produceIntentRead) {
      const pendingRead = produceIntentRead;
      produceIntentRead = null;
      intentReadOutcome = await timedPhase("produceIntentReadWait", () => pendingRead);
    }

    let llmResponse: LLMResponse;
    const llmStartedAt = Date.now();
    // A call the runtime makes itself is this iteration's call, and no model call is spent on it:
    // the plan's continuation at a loop brake (planContinuationAtBrake) or the calculation a draft
    // did in its head (agent/calculation-guard.ts).
    const runtimeCall = pendingRuntimeCall;
    const runtimeAnswer = pendingRuntimeAnswer;
    pendingRuntimeCall = undefined;
    pendingRuntimeAnswer = undefined;
    const answeredByRuntime = runtimeCall !== undefined || runtimeAnswer !== undefined;
    if (!answeredByRuntime) llmCalls += 1;
    try {
      const suppressInitialInlineStreaming = iterationCount === 0 && (
        requiresDelegatedResearch
        || requiresArtifactDelegation
        || workflowCatalogRequired
        || requiresMaintenanceDelegation
        // Only-show-validated-response (orchestration.suppressUnvalidatedDraftStreaming): the honesty
        // guards can reject a tool-free draft and replace it with researched synthesis, so streaming
        // the iteration-0 draft would show an answer that may be discarded. Buffer it instead — a
        // passed draft is still delivered whole as the final message; a rejected one never reaches the
        // user, who sees only the validated answer. Scoped to orchestration_only (where those guards
        // live). Covers EVERY path (up-front classifier, post-draft guard, or a clean pass).
        || (getConfig().orchestration?.suppressUnvalidatedDraftStreaming === true
          && activeMainAssistantToolMode === "orchestration_only")
      );
      const chunkSink = iterationCount === 0 && !suppressInitialInlineStreaming ? opts.onChunk : undefined;
      if (!chunkSink) {
        opts.onStatus?.({
          // "reviewing", not "synthesizing": this fires after EVERY tool round, so it is live
          // status and nothing more. "synthesizing" is kept for the forced paths — a loop or the
          // iteration cap cutting the turn short — which the chat keeps on the finished answer
          // as a narration line, and which would be buried if this routine line shared a phase.
          phase: suppressInitialInlineStreaming ? "routing" : "reviewing",
          message: suppressInitialInlineStreaming
            ? localizedFixedText(TURN_STATUS.routing)
            : localizedFixedText(TURN_STATUS.reviewing),
          iteration: iterationCount,
        });
      }
      // After a search_agents no-match, the hard gate removes the discovery
      // tools so the model cannot loop on broader keyword retries. Under soft
      // routing enforcement we keep them available and rely on the (softened)
      // fallback hint instead — trust-the-LLM over a hard tool removal.
      // orchestration.stableToolBlock: when "freeze", the wire array is the turn's array on
      // EVERY iteration and the two restrictions below (discovery withheld after a
      // search_agents no-match; the forced-orchestration subset) are enforced at the call
      // site instead. Same capability, same refusals — the bytes just stop moving, which is
      // what the KV prefix is keyed on. Both are computed in resolveIterationTools.
      // effectiveOrchestration(), not getConfig(): the eval harness flips orchestration flags
      // through an AsyncLocalStorage overlay, and a flag read straight from the config is
      // invisible to it — so the A/B this flag's own documentation calls for could not be run.
      const freezeToolBlock = (effectiveOrchestration().stableToolBlock ?? "off") === "freeze";
      const withholdDiscoveryTools = Boolean(searchAgentsNoMatchFallbackPrompt) && !softRoutingEnforcement;
      // Cost-center 1 (audit 5d51862f): while the turn still MUST orchestrate and has NOT
      // yet delegated, force a tool call so the slow local model can't burn ~2 min drafting
      // a tool-free prose answer that the source-sensitive / required-research guardrail
      // then rejects and re-runs. Gated on !delegatedResearchRetryUsed so it releases the
      // moment the routing-nudge fallback path takes over (no dead-end), and on
      // _turnDelegationCount===0 so the model can synthesize freely once a specialist ran.
      // #3 (audit 763394da): `--auto` (unattended) means "run autonomously" — a
      // tool-free clarifying question / "I can't create files" refusal (plus a
      // false "I gathered and verified" claim with zero tool calls) is never an
      // acceptable answer to an --auto artifact build. When autonomousModeAntiRefusal
      // is on, an unattended turn whose deliverable-intent classifier saw an
      // artifact request also forces the first tool call, even if the narrower
      // requiresArtifactDelegation signal did not fire. Structural (unattended +
      // wantsArtifact); no topic/keywords.
      // The word lists also fire on a question about making one ("Wie erstelle ich eine
      // Präsentation in PowerPoint?"), so the intent readout is asked as well (started where the
      // lists fired), and its reading that the request asks for an answer releases the arm. Without
      // a reading the lists decide as before only on a deployment that can never give one
      // ("unavailable"); a read that missed this time releases the arm (the user's decision 6,
      // option 3). On a turn that asked no read (a workflow step, an --agent directive turn) the
      // lists decide as before. A question the readout reads as work ("How do I make a good slide
      // about tides?") is still forced (see where the read starts).
      // The discovery prefetch counts as seeing one too (prefetchRoutedToDeliverable): the word
      // lists are English and German, and a request they miss ("Zeichne … als
      // Mermaid-Flussdiagramm") was answered inline although routing had put diagram_designer
      // first. That signal is gated once, where the prefetch starts (autoArtifactArmed: the same
      // flag and unattended), and is true only when that gate passed. It reads the top agent's
      // tools, not the request, so it forces only with the intent readout's word that the request
      // asks for something to be made or done (startProduceIntentRead, started with the prefetch):
      // a question the readout reads as an answer is not forced, and without a reading the
      // orchestrator decides as on any turn.
      // The read is awaited above, before this call's clock starts.
      const autonomousArtifactBuild =
        (autoArtifactArmed && deliverableIntent.wantsArtifact && intentReadOutcome !== "ask" && intentReadOutcome !== "missed")
        || (prefetchRoutedToDeliverable && intentReadOutcome === "produce");
      // The directive (`--agent`) is released by its agent having run, not by the tally: a
      // delegation the tally counted may never have reached that agent.
      // The research requirement is also released by a knowledge-base read that brought content
      // back: that is the retrieval it asks for. Kept forced, a turn that had just searched the
      // knowledge base the user named could only go on searching it or delegate the same question.
      // So is it by a step that acted outside: forced on, the turn could only act again or hand the
      // request to a specialist that does it again (_turnActedOutside).
      const mustOrchestrateBeforeAnswering =
        ((((requiresDelegatedResearch && !_turnRetrievedKnowledgeBaseContent) || requiresArtifactDelegation || workflowCatalogRequired || requiresMaintenanceDelegation || autonomousArtifactBuild)
          && _turnDelegationCount === 0
          && !_turnActedOutside)
          || directiveAgentPending)
        && !inWorkflowStep
        && !delegatedResearchRetryUsed
        && !workflowRunCompletedThisTurn
        && ((_turnToolCallCounts.get("run_workflow") ?? 0) === 0);
      const { forcedPlanState, forceToolChoice, streamTools, restriction } = await resolveIterationTools({
        tools,
        freeze: freezeToolBlock,
        withholdDiscoveryTools,
        forceWanted: mustOrchestrateBeforeAnswering
          && (getConfig().orchestration?.forceToolChoiceWhenOrchestrationRequired ?? true),
        planRecorded: async () => (await loadTurnPlan(session.id)) !== null,
      });
      // The runtime's own call is not the model's choice, and no restriction on the model's choices
      // applies to it.
      iterationToolRestriction = answeredByRuntime ? undefined : restriction;
      // WHICH FORCED CALLS START INSIDE THEIR TOOL CALL (ModelConfig.toolCallPrefill). "required" does
      // not make the call come first on the deployed llama.cpp: it only keeps the turn from ending
      // until a call is complete, so a model that wants to answer itself writes prose up to the
      // ceiling (13,263 characters on the --agent turn of 2026-10-07). With `<tool_call>\n<function=`
      // prefilled, the call is the continuation, and the think block is closed before it.
      // Replayed on the Halo on 2026-10-09 (the turn's own forced requests, 12 per arm in one run),
      // the prefill helped the calls whose next call is already decided and hurt the ones that still
      // have to decide it, so it is asked for on the first kind only:
      // - an --agent directive, named: delegate_to_agent to code_analyst 12 of 12 with and without
      //   it, at half the generation time (6.6 s against 15.4 s median);
      // - a build the turn must hand off (the artifact arms), bare, while no plan exists. Without
      //   it the Mermaid build wrote prose to the 4,000-token ceiling 8 times in 12 and called a
      //   tool the call site refuses the other 4; with it, delegate_to_agent to diagram_designer 12
      //   of 12. A site, a chart and a deck that needs research first routed the same either way.
      // Not on a call forced for research alone: the multi-step plan call then skipped the agent
      // search its tail asks for and planned with web_coder 10 times in 12. Not once a plan exists:
      // on the price question, after a no-op execute_plan, the thinking-off dispatch picked
      // record_plan, run_workflow or execute_plan 12 times in 12 and delegated 0 times, against 7
      // of 12 without it. The provider sends the opener only where the model config names the
      // syntax; unasked, nothing changes.
      // A build's plan call is not followed by an unprefilled dispatch when its step runs. With the
      // prefill the chart build recorded a one-step chart_designer plan 12 times in 12 (7 without).
      // record_plan alone runs a plan with a delegate step in its own call (planRoundFold), so the
      // delegation happens there, and one that succeeds releases the force. A forced call with the
      // plan in place is left only after a failed delegation, or after a plan of direct steps (one
      // website build in 12, either way). Replayed on 2026-10-09, 12 per arm, sent unprefilled as
      // here: after the prefilled chart plan whose step failed, a valid call 12 times in 12; after
      // the one-direct-step website plan, 10 of 12; none ran to the ceiling. Prefilled, the latter
      // picked execute_plan 12 times in 12, a no-op for that plan.
      const forcedCallPrefill: { tool?: string } | undefined = directiveAgentPending
        ? { tool: "delegate_to_agent" }
        : (requiresArtifactDelegation || autonomousArtifactBuild) && forcedPlanState?.planRecorded === false
          ? {}
          : undefined;
      llmResponse = answeredByRuntime ? {
        content: runtimeAnswer ?? null,
        tool_calls: runtimeCall ? [{ ...runtimeCall }] : [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        finishReason: runtimeCall ? "tool_calls" : "stop",
      } : await collectStream(
        provider.stream(
          messages,
          streamTools,
          signal,
          forceToolChoice
            ? {
                toolChoice: "required",
                // Thinking-off is for the DISPATCH. While no plan exists the forced call is the
                // one that records it (record_plan is the only plan tool on offer then), and that
                // call's whole job is the deliberation — see FORCED_TOOL_CALL_CONTROLS.
                ...(forcedPlanState?.planRecorded !== false ? { controls: FORCED_TOOL_CALL_CONTROLS } : {}),
                maxTokens: FORCED_TOOL_CALL_MAX_TOKENS,
                // See forcedCallPrefill above for which forced calls ask for it.
                ...(forcedCallPrefill ? { prefillToolCall: forcedCallPrefill } : {}),
              }
            : undefined,
        ),
        chunkSink,
        {
          // While an --agent directive is pending, a response that calls nothing is replaced by the
          // delegation below, so its prose is a draft the user would see and then lose: it is held
          // back, and dropped once no call came.
          deferTextUntilToolDecision: streamTools.length > 0 || directiveAgentPending,
          ...(directiveAgentPending ? { discardTextWithoutToolCall: true } : {}),
          // Provider chain-of-thought is intentionally not streamed to the
          // client. Keep phase/status telemetry instead of raw reasoning.
        },
      );
      const llmDurationMs = Date.now() - llmStartedAt;
      llmTimeMs += llmDurationMs;
      if (firstModelResponseMs === undefined) {
        firstModelResponseMs = Date.now() - turnStartedAt;
      }
      if (llmResponse.reasoning && llmResponse.reasoning.trim()) {
        const reasoningText = llmResponse.reasoning.trim();
        logAudit("agent_reasoning", {
          iteration: iterationCount,
          reasoningChars: reasoningText.length,
          // Do not persist raw chain-of-thought. It can contain unredacted tool
          // observations and is not required for operational telemetry.
          reasoningCaptured: true,
        }, { sessionId: session.id, channel: session.channel, severity: "info" });
      }
      // A FORCED CALL THAT RETURNED PROSE IS A FAILED TOOL CALL, NOT A TRUNCATED ANSWER.
      //
      // continueLengthLimitedResponse exists for a real answer the completion cap cut in half.
      // It is the wrong instrument here. When forceToolChoice was set, the model was REQUIRED to
      // emit an orchestration tool call; prose means it did not, and the turn already knows that
      // prose cannot stand — the same conditions that set mustOrchestrateBeforeAnswering are what
      // `tool_free_research_answer_rejected` fires on afterwards. Continuing it spends the
      // completion budget extending an answer the runtime is already committed to rejecting.
      //
      // Session 887379b3 is the bill: a forced call burned its full 8,000 tokens (150.0 s), the
      // continuation burned 8,000 more (155.3 s), the second continuation another 8,000 (143.2 s)
      // — 448 s of a 506 s turn, 24,000 tokens generated and every one discarded, and the answer
      // was then rejected exactly as predicted. The turn's own guardrail had flagged it
      // `upfront_source_sensitive_detected` 2 minutes before the first burn began.
      //
      // Skipping the continuation leaves llmResponse as the cut prose. The iteration loop then
      // proceeds as it does for any tool-free answer on an orchestration turn: the routing nudge
      // fires and the next call gets its chance to delegate — which is what eventually produced
      // the answer in that session anyway, 448 s later than it needed to.
      const forcedCallReturnedProse = forceToolChoice
        && llmResponse.tool_calls.length === 0
        && llmResponse.finishReason === "length";
      if (forcedCallReturnedProse) {
        logAudit("guardrail_flagged", {
          type: "forced_tool_call_burned_budget",
          iteration: iterationCount,
          completionChars: llmResponse.content?.length ?? 0,
          toolsOffered: streamTools.length,
          finishReason: "length",
        }, { sessionId: session.id, channel: session.channel, severity: "warn" });
        guardrailEvents.push({
          type: "forced_tool_call_burned_budget",
          details: `forced tool call returned ${llmResponse.content?.length ?? 0} chars of prose and hit the completion cap; continuation skipped`,
        });
      }
      // Nor is a response the --agent dispatch below replaces: while the directive is pending, one
      // that calls nothing becomes the delegation, its prose discarded. Continued, a call left unforced
      // (orchestration.forceToolChoiceWhenOrchestrationRequired off, or after a workflow ran) spent up
      // to MAX_LENGTH_CONTINUATION_ATTEMPTS slow-model calls on that prose, and on iteration 0 their
      // text streamed to the user, who then lost it (integration review, 2026-10-08).
      const replacedByDirectiveDispatch = directiveAgentPending && llmResponse.tool_calls.length === 0;
      if (!forcedCallReturnedProse && !replacedByDirectiveDispatch && llmResponse.tool_calls.length === 0 && llmResponse.finishReason === "length") {
        const continued = await continueLengthLimitedResponse(provider, messages, llmResponse, signal, chunkSink);
        llmResponse = continued.response;
        llmCalls += continued.additionalCalls;
        llmTimeMs += continued.additionalTimeMs;
        if (continued.runawayInlineArtifact) {
          // Orchestrator inlined a giant code block instead of delegating to
          // an artifact-writing specialist. We stopped the length-continuation
          // loop early so the partial doesn't balloon further, but the
          // partial itself is still going out — flag it so the scorecard
          // doesn't claim a clean turn.
          guardrailEvents.push({ type: "runaway_inline_artifact", details: `orchestrator inlined ${llmResponse.content?.length ?? 0} chars of code instead of delegating` });
          logAudit("guardrail_flagged", {
            type: "runaway_inline_artifact",
            completionChars: llmResponse.content?.length ?? 0,
            iteration: iterationCount,
            finishReason: "length",
          }, { sessionId: session.id, channel: session.channel, severity: "warn" });
        }
      } else if (
        llmResponse.tool_calls.length === 0
        && typeof llmResponse.content === "string"
        && looksLikeRunawayInlineArtifact(llmResponse.content)
      ) {
        // Same shape as the length-continuation case, but the model finished
        // cleanly within the completion budget. Observed live in session
        // 006ca6bf turn 12:49: completionChars=40857, finishReason="stop",
        // toolCallsRequested=0 — the orchestrator dumped 40 KB of HTML into
        // chat in one shot and the scorecard reported a clean turn. Flag it
        // here so the audit catches both finishReason="length" AND
        // finishReason="stop" variants of the same failure.
        guardrailEvents.push({ type: "runaway_inline_artifact", details: `orchestrator inlined ${llmResponse.content.length} chars of code in one shot instead of delegating` });
        logAudit("guardrail_flagged", {
          type: "runaway_inline_artifact",
          completionChars: llmResponse.content.length,
          iteration: iterationCount,
          finishReason: llmResponse.finishReason ?? "stop",
        }, { sessionId: session.id, channel: session.channel, severity: "warn" });
      }
    } catch (err) {
      // A STOP IS NOT A PROVIDER ERROR. Session 807684e9: the person pressed Stop 1.2 s after the
      // image delegation returned, the cancel aborted this call 90 ms later, and the abort landed
      // here as "LLM call failed" — so the backstop below relayed the specialist's summary as the
      // turn's answer, persisted and delivered, to someone who had asked for nothing more. The loop
      // top already reads an abort that is not the internal deadline as a cancel; a call it cut
      // short takes the same exit. The salvage and the backstop stay for provider errors and for
      // the deadline, where the run wanted to finish.
      if (opts.signal?.aborted === true || (signal.aborted && !timeoutSignal.aborted)) {
        log.info({ sessionId: session.id, iteration: iterationCount }, "LLM call aborted by a stop — turn cancelled");
        return blocked(
          "Request cancelled or timed out",
          getTurnSwarmState(),
          buildTurnPerformanceMetrics({
            turnStartedAt,
            firstModelResponseMs,
            llmCalls,
            llmTimeMs,
            toolCallsRequested,
            toolExecutionTimeMs,
            lastPromptMetrics,
            completionChars: 0,
            finishReason: "aborted",
            blocked: true,
            toolIterations: iterationCount,
          }),
        );
      }
      log.error({ err, sessionId: session.id }, "LLM call failed");
      // THE MODEL'S OWN PARTIAL OUTRANKS THE EVIDENCE BACKSTOP.
      //
      // collectStream now attaches what it had accumulated when the stream was cut. That is a
      // better answer than anything reassembled from delegate evidence below, because it IS the
      // answer this turn was writing — and until it existed, a cut orchestrator call delivered
      // nothing whatever it had produced. Session 40dbcb5f: nineteen minutes, prose in hand,
      // zero characters to the user.
      //
      // Only substantive prose qualifies. A cut that produced a sentence fragment is not worth
      // shipping over the evidence path, and reasoning alone is never shown — it is the model's
      // scratchpad, not its answer. The caveat is mandatory: this text did not finish.
      const partial = (err as { partialResponse?: LLMResponse } | null)?.partialResponse;
      // This call was made only because a finished draft was held back for the calculator.
      if (calculationHeldDraft !== undefined) return releaseHeldDraft(calculationHeldDraft, "llm_error_held_draft", err);
      if (directiveAgentPending && !timeoutSignal.aborted) {
        // A pending --agent turn's call broke off: a stall, a socket error. Its one right answer
        // was the delegation to the named agent, and the directive block below dispatches it in
        // the call's place, as it does for a call that answered in prose (3842498). The call's
        // prose is the orchestrator's own answer, which the turn does not show (3ec7141): salvaged,
        // it shipped as the turn's answer and the named agent never ran (integration review,
        // 2026-10-08). Past the turn's deadline there is no time left to run the agent; the turn
        // ends below as any other cut call does, without that prose.
        llmResponse = {
          content: null,
          tool_calls: [],
          usage: partial?.usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          finishReason: "incomplete",
        };
      } else {
        const partialText = typeof partial?.content === "string" ? partial.content.trim() : "";
        if (!directiveAgentPending && partialText.length >= MIN_SUBSTANTIVE_OUTPUT_CHARS) {
          const cleaned = sanitizeUserFacingAssistantResponse(partialText, 0);
          if (cleaned.trim().length >= MIN_SUBSTANTIVE_OUTPUT_CHARS) {
            const finalResponse = prependTurnIncompleteCaveat(cleaned);
            persistAssistantTurnState(session, finalResponse, getTurnSwarmState());
            if (opts.onChunk) opts.onChunk(finalResponse);
            logAudit("guardrail_flagged", {
              type: "llm_error_partial_salvaged",
              error: String(err).slice(0, 300),
              partialChars: cleaned.length,
              reasoningChars: partial?.reasoning?.length ?? 0,
            }, { sessionId: session.id, channel: session.channel, severity: "warn" });
            const performance = buildTurnPerformanceMetrics({
              turnStartedAt,
              firstModelResponseMs,
              llmCalls,
              llmTimeMs,
              toolCallsRequested,
              toolExecutionTimeMs,
              lastPromptMetrics,
              completionChars: finalResponse.length,
              finishReason: "llm_error_partial_salvaged",
              blocked: false,
              toolIterations: iterationCount,
            });
            logAudit("turn_performance", { ...performance, usage: totalUsage }, {
              sessionId: session.id, channel: session.channel, severity: "info",
            });
            logAudit("message_sent", { length: finalResponse.length, toolCalls: iterationCount, usage: totalUsage, performance }, {
              sessionId: session.id, channel: session.channel, severity: "info",
            });
            return earlyReturnLearning({
              response: finalResponse,
              toolCallsExecuted: iterationCount,
              guardrailEvents,
              usage: totalUsage,
              blocked: false,
              swarmState: getTurnSwarmState(),
              performance,
              qualityScorecard: buildCurrentTurnScorecard(finalResponse.length, "llm_error_partial_salvaged"),
            });
          }
        }
        const delegateEvidence = findRecentDelegateEvidence(session.getHistory(), { scopeToCurrentTurn: true });
        const sharedFactsEvidence = await getSharedFactsEvidenceForFinalSynthesis(session.id);
        const recoveryEvidence = chooseBetterRecoveryEvidence(delegateEvidence, sharedFactsEvidence, { preferHigherScore: false });
        // No model writes this reply, so a raw tool dump would ship as it stands; the turn reports the
        // model error instead, as when there is no evidence at all.
        if (recoveryEvidence && !looksLikeRawToolEvidenceDump(recoveryEvidence.evidence)) {
          const finalResponse = formatRecoveryEvidenceForFinalUser(recoveryEvidence.evidence, {
            sourceSensitive: initialDynamicGuidance?.sourceSensitive ?? false,
          });
          persistAssistantTurnState(session, finalResponse, getTurnSwarmState());
          if (opts.onChunk) opts.onChunk(finalResponse);
          const performance = buildTurnPerformanceMetrics({
            turnStartedAt,
            firstModelResponseMs,
            llmCalls,
            llmTimeMs,
            toolCallsRequested,
            toolExecutionTimeMs,
            lastPromptMetrics,
            completionChars: finalResponse.length,
            finishReason: "llm_error_evidence_backstop",
            blocked: false,
            toolIterations: iterationCount,
          });
          logAudit("guardrail_flagged", {
            type: "llm_error_evidence_backstop",
            error: String(err).slice(0, 300),
            evidenceLength: recoveryEvidence.evidence.length,
            evidenceItems: recoveryEvidence.itemCount,
          }, { sessionId: session.id, channel: session.channel, severity: "warn" });
          logAudit("turn_performance", { ...performance, usage: totalUsage }, {
            sessionId: session.id,
            channel: session.channel,
            severity: "info",
          });
          logAudit("message_sent", { length: finalResponse.length, toolCalls: iterationCount, usage: totalUsage, performance }, {
            sessionId: session.id,
            channel: session.channel,
            severity: "info",
          });
          return earlyReturnLearning({
            response: finalResponse,
            toolCallsExecuted: iterationCount,
            guardrailEvents,
            usage: totalUsage,
            blocked: false,
            swarmState: getTurnSwarmState(),
            performance,
            qualityScorecard: buildCurrentTurnScorecard(finalResponse.length, "llm_error_evidence_backstop"),
          });
        }
        return blocked(
          `LLM error: ${String(err)}`,
          getTurnSwarmState(),
          buildTurnPerformanceMetrics({
            turnStartedAt,
            firstModelResponseMs,
            llmCalls,
            llmTimeMs,
            toolCallsRequested,
            toolExecutionTimeMs,
            lastPromptMetrics,
            completionChars: 0,
            finishReason: "llm_error",
            blocked: true,
            toolIterations: iterationCount,
          }),
        );
      }
    }

    totalUsage.promptTokens += llmResponse.usage.promptTokens;
    totalUsage.completionTokens += llmResponse.usage.completionTokens;
    totalUsage.totalTokens += llmResponse.usage.totalTokens;
    if (!answeredByRuntime && (llmResponse.tool_calls.length > 0 || llmResponse.content?.trim())) calculationHeldDraft = undefined;

    // The user named the agent (`--agent`): a response that calls nothing is replaced by the
    // delegation itself, the user's request as its task. The forced tool choice alone did not hold:
    // under `tool_choice: required` the local model wrote 13,000 characters of prose, and the turn
    // shipped them as the answer (E2E, 2026-10-07).
    if (directiveAgent !== undefined && directiveAgentPending && llmResponse.tool_calls.length === 0) {
      // The request goes as it is, with what the orchestrator had in view beside it: the excerpts
      // of this turn's attachments and the exchange before it (directive-agent.ts). The excerpts
      // stay out of the arguments, which the history and the audit keep after the next turn has
      // pruned the excerpts' own note; the call is handed them when it runs.
      const { context, documents } = buildDirectiveDelegationContext(session.getHistory(), { priorUserRequest, priorAssistantAnswer });
      const dispatchId = `directive_${randomUUID()}`;
      runtimeDispatchDocuments = documents ? { toolCallId: dispatchId, documents } : undefined;
      // Built afresh: the prose call's truncation marker must not mark the dispatch incomplete.
      llmResponse = {
        content: null,
        tool_calls: [{
          id: dispatchId,
          name: "delegate_to_agent",
          arguments: { agentName: directiveAgent, task: userMessage, ...(context ? { context } : {}) },
        }],
        usage: llmResponse.usage,
        finishReason: "tool_calls",
      };
      logAudit("tool_call_recovered", {
        originalTool: null,
        rewrittenTo: "delegate_to_agent",
        reason: "directive_agent_dispatched",
        agentName: directiveAgent,
      }, { sessionId: session.id, severity: "warn" });
      guardrailEvents.push({ type: "tool_recovered", details: `directive_agent_dispatched:${directiveAgent}` });
    }

    for (const tc of llmResponse.tool_calls) normalizeToolCall(tc);
    if (directiveAgent !== undefined && directiveAgentPending) {
      for (const tc of llmResponse.tool_calls) {
        if (!nameDirectedAgentOnDelegation(tc, directiveAgent)) continue;
        logAudit("tool_call_recovered", {
          originalTool: "delegate_to_agent",
          rewrittenTo: "delegate_to_agent",
          reason: "directive_agent_named",
          agentName: directiveAgent,
        }, { sessionId: session.id, severity: "info" });
        guardrailEvents.push({ type: "tool_recovered", details: `directive_agent_named:${directiveAgent}` });
      }
    }
    llmResponse.tool_calls = collapseDuplicateToolCallsInResponse(llmResponse.tool_calls, session.id, guardrailEvents);
    llmResponse.tool_calls = collapseExcessDirectDelegationsInResponse(llmResponse.tool_calls, session.id, guardrailEvents, stashDiscardedBuilderTask);
    llmResponse.tool_calls = collapseMixedOrchestrationLaunchersInResponse(llmResponse.tool_calls, session.id, guardrailEvents);
    llmResponse.tool_calls = collapseMixedDiscoveryAndOrchestrationToolsInResponse(llmResponse.tool_calls, session.id, guardrailEvents);
    // Scope the "evidence already exists" check to THIS turn: the gate means
    // "only rewrite the FIRST delegation, before this turn has gathered any
    // evidence." Reaching across turns let a PRIOR turn's deliverable disable the
    // rewrite, so the orchestrator's assumption-laden elaboration passed straight
    // through instead of being re-anchored on the user's verbatim request (audit
    // c33e65dd: a "Fable 5" question delegated as "Fable, das neue Spiel von
    // Playground Games/Xbox …" — fabricated specifics the user never gave).
    const sourceSensitiveOriginalRequestEnforcementActive = Boolean(
      initialDynamicGuidance?.sourceSensitive
      && !inWorkflowStep
      && (!findRecentDelegateEvidence(session.getHistory(), { scopeToCurrentTurn: true }) || _consecutiveDelegationFailures > 0),
    );
    if (sourceSensitiveOriginalRequestEnforcementActive) {
      for (const tc of llmResponse.tool_calls) {
        if (tc.id === calculationDispatchId) continue;
        enforceSourceSensitiveOriginalRequestOnToolCall(tc, researchSubject, initialDynamicGuidance, session.id, guardrailEvents, stashDiscardedBuilderTask);
      }
    }
    if (requiredResearchFallbackRoute) {
      for (const tc of llmResponse.tool_calls) {
        // The route stays set for the whole turn. Once the research has run, a calculation with what
        // it found is the next step, not a way around it: rewritten, it asked the same researcher
        // the same question again and was served the cached result.
        if (tc.id === calculationDispatchId || (delegatedBeyondCalculation() && isDelegationToAgent(tc, CALCULATOR_AGENT))) continue;
        enforceRequiredResearchFallbackRouteOnToolCall(tc, requiredResearchFallbackRoute, session.id, guardrailEvents);
      }
    }
    // This response asks only for the delegation the user directed the turn to, and that agent has
    // not run yet. The workflow-catalog check and the synthesis-required guard below let it through,
    // and the workflow-run force after a catalog search spares the whole directed turn: the user
    // named the agent, and a catalog match or a synthesis note left by other orchestration is the
    // runtime's own guess. Turned away, it never ran at all — the workflow ran in its place, or the
    // guard rejected it and shipped a forced partial answer (review of 3842498, 2026-10-08).
    const directiveDelegationRequested = directiveAgent !== undefined
      && directiveAgentPending
      && llmResponse.tool_calls.length > 0
      && llmResponse.tool_calls.every((toolCall) => isDelegationToAgent(toolCall, directiveAgent));
    // Neither does a check on what the MODEL chose to call turn away the runtime's own calculation.
    const calculationRequested = calculationDispatchId !== undefined
      && llmResponse.tool_calls.some((toolCall) => toolCall.id === calculationDispatchId);
    // The model hands a calculation over itself, as its instructions say: the total of what the
    // research returned is the next step and not the same research once more. Turned away by the
    // synthesis-required guard, the turn ended in a "research incomplete" answer with a total from
    // the model's head. As often as the calculator may still run this turn; after that the answer is
    // written from what there is.
    const callsOnlyCalculator = llmResponse.tool_calls.length > 0
      && llmResponse.tool_calls.every((toolCall) => isDelegationToAgent(toolCall, CALCULATOR_AGENT));
    const calculatorCalled = callsOnlyCalculator && calculatorMayRun();
    const calculatorSpent = callsOnlyCalculator && !calculatorCalled && _turnDelegationCount > 0;
    // Putting something on the stage (agent/stage.ts) is part of giving the answer and no further step:
    // turned away, what a specialist found out could never be shown.
    const onlyShows = opts.stage !== undefined && llmResponse.tool_calls.length > 0 && llmResponse.tool_calls.every((toolCall) => toolCall.name === STAGE_TOOL);

    if (llmResponse.tool_calls.length > 0 && llmResponse.content?.trim()) {
      logAudit("assistant_text_with_tool_calls_suppressed", {
        contentChars: llmResponse.content.length,
        toolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
        finishReason: llmResponse.finishReason,
      }, { sessionId: session.id, severity: "warn" });
      guardrailEvents.push({ type: "assistant_text_suppressed", details: "tool_call_response" });
      // Keep the text in scope for the terminal-exit evidence backstop.
      // Only retain meaningfully-long content (>= 200 chars) — anything
      // shorter is almost certainly narration like "I'll call X next".
      const trimmedContent = llmResponse.content.trim();
      if (trimmedContent.length >= 200) {
        lastSuppressedAssistantText = trimmedContent;
      }
      llmResponse = { ...llmResponse, content: null };
    }

    // ── Pre-emptive synthesis: every requested tool is already at its
    // per-turn cap.  Without this guard the runtime invokes each tool,
    // gets blocked with reason=per_turn_limit, accumulates blocked
    // results, and only forces synthesis after FULLY_BLOCKED_ITERATION_THRESHOLD
    // (= 2) consecutive zero-execution iterations — burning two LLM calls
    // worth of latency and tokens for no gain.  When we can predict
    // every call will be blocked, skip directly to the terminal synthesis
    // path with the same finishReason the post-hoc detector would emit.
    //
    // Exclusion: orchestration launchers (delegate_to_agent and friends)
    // have richer cap-hit handling further down in the per-tool-call loop
    // — buildDelegationLoopResponse emits a "best grounded result collected
    // so far" message with the harvested evidence plus an explicit "raise
    // the limit / stop here" question to the user.  Pre-empting on those
    // would replace that targeted UX with the generic evidence-backstop,
    // which is strictly worse for the operator.
    const ORCHESTRATION_LAUNCHER_PREEMPT_EXCLUSIONS = new Set([
      "delegate_to_agent",
      "parallel_delegate",
      "swarm_delegate",
      "run_task_graph",
      "run_workflow",
    ]);
    if (
      llmResponse.tool_calls.length > 0
      && llmResponse.tool_calls.every((tc) => {
        if (ORCHESTRATION_LAUNCHER_PREEMPT_EXCLUSIONS.has(tc.name)) return false;
        const limit = getPerTurnToolCallLimit(tc.name);
        if (!limit) return false;
        const current = _turnToolCallCounts.get(tc.name) ?? 0;
        return current >= limit;
      })
    ) {
      const blockedNames = [...new Set(llmResponse.tool_calls.map((tc) => tc.name))];
      logAudit("tool_loop_detected", {
        reason: "all_tool_calls_capped_preempt",
        blockedTools: blockedNames,
        iterations: iterationCount,
      }, { sessionId: session.id, severity: "warn" });
      guardrailEvents.push({ type: "synthesis_required", details: "preempt_all_capped" });
      terminalFinishReason = onlyShows ? STAGE_FULL : "all_tool_calls_blocked";
      terminalSynthesisInstruction = onlyShows ? STAGE_FULL_INSTRUCTION :
        "Every tool the model attempted in this iteration has already hit its per-turn cap. Stop trying tools. Using ONLY the evidence already present in the conversation, write the best possible final answer now. Do NOT invent missing information.";
      _forcedSynthesisFired = true;
      log.warn(
        { iterationCount, blockedTools: blockedNames },
        "Pre-emptive synthesis: all requested tools already at per-turn cap",
      );
      break;
    }

    const workflowCatalogToolRequested = llmResponse.tool_calls.some((toolCall) => isWorkflowCatalogToolName(toolCall.name));
    const runWorkflowRequested = llmResponse.tool_calls.some((toolCall) => toolCall.name === "run_workflow");
    const approvedRunCandidateToolRequested = approvedRunCandidateFollowUp
      ? llmResponse.tool_calls.some((toolCall) => isApprovedRunCandidateToolCall(toolCall, approvedRunCandidateFollowUp))
      : false;
    if (workflowCatalogToolRequested) {
      workflowCatalogAttemptedThisTurn = true;
    }

    const maintenanceDelegationToolRequested = llmResponse.tool_calls.some((toolCall) =>
      toolCall.name === "delegate_to_agent"
      || toolCall.name === "parallel_delegate"
      || toolCall.name === "run_task_graph"
      || toolCall.name === "create_ephemeral_agent"
    );
    if (requiresSwarmMaintenanceDelegation && !maintenanceDelegationToolRequested && llmResponse.tool_calls.length > 0) {
      if (!maintenanceMisrouteRetryUsed) {
        maintenanceMisrouteRetryUsed = true;
        maintenanceDelegationEnforcementPrompt = [
          "COMPLIANCE CORRECTION: This is StarlingAI swarm maintenance or scene/job authoring, not a request to discover or execute reusable workflows.",
          "Do NOT call search_workflows, run_workflow, search_agents, list_agents, or unavailable file-listing pseudo-tools for this request.",
          "You MUST call delegate_to_agent now with agentName='swarm_maintainer' and pass the full user request as the task.",
          "A workflow-search-only response is invalid for this turn.",
        ].join(" ");
        guardrailEvents.push({ type: "delegation_required", details: "maintenance_misroute_rejected" });
        logAudit("guardrail_flagged", {
          type: "maintenance_misroute_rejected",
          toolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
          swarmMaintenanceSensitive: initialDynamicGuidance?.swarmMaintenanceSensitive ?? false,
        }, { sessionId: session.id, severity: "warn" });
        opts.onStatus?.({ phase: "guardrail", message: localizedFixedText(TURN_STATUS.maintenanceRoute), iteration: iterationCount });
        continue;
      }

      guardrailEvents.push({ type: "delegation_required", details: "maintenance_misroute_released" });
      logAudit("guardrail_flagged", {
        type: "maintenance_misroute_released",
        toolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
      }, { sessionId: session.id, severity: "info" });
    }

    if (approvedRunCandidateFollowUp && !workflowRunCompletedThisTurn && !approvedRunCandidateToolRequested) {
      if (!approvedRunCandidateRetryUsed) {
        approvedRunCandidateRetryUsed = true;
        approvedRunCandidateEnforcementPrompt = [
          "COMPLIANCE CORRECTION: the user just approved a recent n8n RUN_CANDIDATE follow-up.",
          `You MUST call run_workflow now with name "${approvedRunCandidateFollowUp.workflowName}", workflowType "${approvedRunCandidateFollowUp.workflowType}", and params.workflowName "${approvedRunCandidateFollowUp.candidateName}".`,
          "Do NOT call search_agents, search_workflows, delegate_to_agent, parallel_delegate, run_task_graph, or give a tool-free answer first.",
          "Any response that skips this exact run_workflow call is invalid for this turn.",
        ].join(" ");
        guardrailEvents.push({ type: "workflow_required", details: "approved_run_candidate_follow_up_rejected" });
        logAudit("guardrail_flagged", {
          type: "approved_run_candidate_follow_up_rejected",
          candidateName: approvedRunCandidateFollowUp.candidateName,
          toolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
        }, { sessionId: session.id, severity: "warn" });
        continue;
      }

      return blocked(
        "This turn required running the approved n8n workflow candidate, but the model still skipped the required run_workflow call.",
        getTurnSwarmState(),
        buildTurnPerformanceMetrics({
          turnStartedAt,
          firstModelResponseMs,
          llmCalls,
          llmTimeMs,
          toolCallsRequested,
          toolExecutionTimeMs,
          lastPromptMetrics,
          completionChars: 0,
          finishReason: "missing_approved_run_candidate_execution",
          blocked: true,
          toolIterations: iterationCount,
        }),
      );
    }

    // Set when the deterministic workflow-run force (below) rewrites this iteration's
    // tool calls into a single run_workflow. That forced call must be exempt from the
    // synthesis-required / user-response-required terminal guards further down — running
    // the curated workflow IS the deliverable path, not a re-research loop (audit
    // b8e3b68f: the force fired but was rejected by the synthesis-required guard).
    let forcedWorkflowRunThisIteration = false;

    // WRONG-WORKFLOW REDIRECT: the model can run a DIFFERENT workflow than the one the
    // user's request high-precision-matches. detectWorkflowCatalogSignal.strongestMatch
    // is derived from the USER MESSAGE via author-declared catalogTriggers (action-verb
    // gated) — the authoritative "this request IS this workflow" signal — whereas the
    // model often biases its OWN search_workflows query and then runs the top-ranked
    // result (audit e0cf4ca8: a reveal.js-presentation request with verified images and
    // sources biased the query to "deep research paper" and ran deep_research_packet,
    // which builds a paper-only dossier with NO deck/slides/notes). When the model runs a
    // run_workflow whose name differs from the strong catalog match, rewrite it to the
    // catalog match (once; the existing force-release path covers a later failure).
    const catalogPinnedMatch = workflowCatalogSignal.reason === "catalog_match"
      ? workflowCatalogSignal.strongestMatch
      : undefined;
    if (catalogPinnedMatch && !workflowRedirectUsed && !workflowRunCompletedThisTurn) {
      const runWorkflowCall = llmResponse.tool_calls.find((toolCall) => toolCall.name === "run_workflow");
      const chosenWorkflowName = runWorkflowCall
        ? String((runWorkflowCall.arguments as Record<string, unknown>)?.["name"] ?? "").trim()
        : "";
      if (runWorkflowCall && chosenWorkflowName && chosenWorkflowName !== catalogPinnedMatch.name) {
        workflowRedirectUsed = true;
        forcedWorkflowRunThisIteration = true;
        const redirectArgs = runWorkflowCall.arguments as Record<string, unknown>;
        redirectArgs["name"] = catalogPinnedMatch.name;
        redirectArgs["workflowType"] = catalogPinnedMatch.workflowType;
        if (!redirectArgs["context"]) redirectArgs["context"] = userMessage;
        // The dropped params targeted the other workflow; the catalog-matched job derives
        // its topic from the user request carried in `context` (same as the force path).
        delete redirectArgs["params"];
        guardrailEvents.push({ type: "workflow_required", details: "workflow_redirected_to_catalog_match" });
        logAudit("tool_call_recovered", {
          originalTool: "run_workflow",
          rewrittenTo: "run_workflow",
          reason: "workflow_redirected_to_catalog_match",
          from: chosenWorkflowName,
          workflowName: catalogPinnedMatch.name,
          workflowType: catalogPinnedMatch.workflowType,
        }, { sessionId: session.id, severity: "warn" });
      }
    }

    const nonWorkflowOrchestrationRequested = llmResponse.tool_calls.some((toolCall) =>
      // Use the broader swarm-state set, not just ORCHESTRATION_LAUNCHER_TOOL_NAMES, so
      // swarm_delegate counts too: otherwise the model bypasses the workflow-run force by
      // delegating research directly (audit b8e3b68f: 2x swarm_delegate ran the source
      // research first, forcing synthesis BEFORE the late run_workflow force could fire,
      // so the sourced_presentation scene never ran and the deck shipped guessed images).
      PERSISTED_SWARM_STATE_TOOL_NAMES.has(toolCall.name) && toolCall.name !== "run_workflow"
    );
    const nonWorkflowDiscoveryRequested = llmResponse.tool_calls.some((toolCall) =>
      AGENT_DISCOVERY_TOOL_NAMES.has(toolCall.name) && toolCall.name !== "search_workflows"
    );
    const repeatedWorkflowSearchRequested = llmResponse.tool_calls.some((toolCall) => toolCall.name === "search_workflows");
    // A directed turn is not held to this check at all, as the two tool-free checks further down are
    // not. Exempting only the directed delegation left every other call to it: an undirected
    // delegation before the named agent ran, or a follow-up delegation after it ran, was dropped with
    // "Call run_workflow now" and, made again, rewritten into the matched workflow, so a workflow the
    // user did not name ran before or after the agent they did (review of 71d2057, 2026-10-08).
    // A scene or job step is not held to it either. Its own task names the workflow it runs, so a
    // search there finds that workflow; the check then dropped the step's delegation to the agents
    // its author named with "Call run_workflow now", and the rewrite below would have turned it into
    // a run of the running workflow, or of another one, in their place (E2E 2026-10-08).
    if (
      !workflowCatalogSuppressedForMaintenance
      && !isWorkflowExecutionTurn
      &&
      shouldRequireWorkflowExecutionAfterSearch(workflowSearchMatches)
      && !workflowRunCompletedThisTurn
      && !runWorkflowRequested
      && directiveAgent === undefined
      && !calculationRequested
      && (nonWorkflowOrchestrationRequested || nonWorkflowDiscoveryRequested || repeatedWorkflowSearchRequested)
    ) {
      if (!workflowExecutionRetryUsed) {
        workflowExecutionRetryUsed = true;
        workflowExecutionEnforcementPrompt = formatWorkflowExecutionPromptFromSearch(workflowSearchMatches);
        guardrailEvents.push({ type: "workflow_required", details: "workflow_run_required_after_search" });
        logAudit("guardrail_flagged", {
          type: "workflow_run_required_after_search",
          toolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
          workflowMatches: workflowSearchMatches.slice(0, 3),
        }, { sessionId: session.id, severity: "warn" });
        continue;
      }

      // Nudged once but the model STILL chose a non-workflow path (e.g. direct
      // delegation) despite a strong reusable match. The slow local model often
      // won't comply with a prompt nudge, and the source-sensitive auto-research
      // /auto-build path it falls into here ships a worse result than the curated
      // workflow — e.g. the `sourced_presentation` scene verifies image URLs via
      // fetch_image instead of letting an auto-build embed guessed hotlinks. So on
      // the SECOND miss, deterministically rewrite the orchestration call to the
      // strong match's run_workflow, mirroring the source-sensitive original-request
      // rewrite (which also can't rely on the model's compliance). The original user
      // request rides along as `context` so the scene's agents see the real topic
      // even though the scene template only carries default param placeholders.
      // Prefer the high-precision catalog-trigger match (from the user message) over the
      // model's own search ranking, which it can bias with a slanted query.
      const forcedWorkflowMatch = catalogPinnedMatch ?? workflowSearchMatches[0];
      if (!workflowExecutionForceUsed && forcedWorkflowMatch) {
        workflowExecutionForceUsed = true;
        forcedWorkflowRunThisIteration = true;
        workflowExecutionEnforcementPrompt = "";
        const forcedToolCallId = llmResponse.tool_calls[0]?.id ?? `forced_run_workflow_${iterationCount}`;
        llmResponse.tool_calls = [{
          id: forcedToolCallId,
          name: "run_workflow",
          arguments: {
            name: forcedWorkflowMatch.name,
            workflowType: forcedWorkflowMatch.workflowType,
            context: userMessage,
          },
        }];
        guardrailEvents.push({ type: "workflow_required", details: "workflow_run_forced_after_search" });
        logAudit("tool_call_recovered", {
          originalTool: "non_workflow_orchestration",
          rewrittenTo: "run_workflow",
          reason: "workflow_run_forced_after_search",
          workflowName: forcedWorkflowMatch.name,
          workflowType: forcedWorkflowMatch.workflowType,
          score: forcedWorkflowMatch.score,
        }, { sessionId: session.id, severity: "warn" });
        // Fall through (no `continue`): the rewritten run_workflow call executes
        // in this iteration via the tool-dispatch loop below. On success this sets
        // workflowRunCompletedThisTurn so this block never re-fires; on a concrete
        // failure the model pivots and the `else` arm below releases.
      } else {
        // Already forced once and we're back here — the forced workflow run did
        // not resolve the turn (it failed for a concrete reason and the model
        // pivoted to ad-hoc delegation). Trust that choice rather than dead-ending.
        workflowExecutionEnforcementPrompt = "";
        guardrailEvents.push({ type: "workflow_required", details: "workflow_run_released_after_search" });
        logAudit("guardrail_flagged", {
          type: "workflow_run_released_after_search",
          toolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
          workflowMatches: workflowSearchMatches.slice(0, 3),
        }, { sessionId: session.id, severity: "info" });
      }
    }

    // The directed delegation is not held to the catalog check either: dropped, it was followed by
    // a correction to run the matched workflow instead, beside the line that names the agent, and a
    // model that obeyed ran the workflow before the agent (review of d5bc749, 2026-10-08).
    if (workflowCatalogRequired && !workflowCatalogAttemptedThisTurn && llmResponse.tool_calls.length > 0 && !directiveDelegationRequested && !calculationRequested) {
      if (!workflowCatalogRetryUsed) {
        workflowCatalogRetryUsed = true;
        workflowCatalogEnforcementPrompt = [
          "COMPLIANCE CORRECTION: This request is workflow-shaped and reusable workflow tools are available.",
          "Do NOT jump straight to delegate_to_agent or a direct natural-language answer.",
          "You MUST inspect the workflow catalog first.",
          ...(workflowCatalogSignal.strongestMatch
            ? [`Strong reusable match: ${workflowCatalogSignal.strongestMatch.name} [${workflowCatalogSignal.strongestMatch.workflowType}].`]
            : []),
          "If the exact reusable scene, job, or workflow is already known, call run_workflow now.",
          "Otherwise call search_workflows now, then either run_workflow or explain the catalog matches honestly.",
          "A catalog-free response is invalid for this turn.",
        ].join(" ");
        guardrailEvents.push({ type: "workflow_required", details: "workflow_catalog_check_rejected" });
        logAudit("guardrail_flagged", {
          type: "workflow_catalog_check_rejected",
          toolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
          strongestMatch: workflowCatalogSignal.strongestMatch,
          reason: workflowCatalogSignal.reason,
        }, { sessionId: session.id, severity: "warn" });
        continue;
      }

      // Already nudged once this turn. The workflow-catalog check is a soft
      // routing heuristic, not a hard gate — trust the model's tool calls
      // instead of dead-ending into an empty answer. Let the requested tools
      // (e.g. delegate_to_agent, rag_ingest/rag_search) execute.
      workflowCatalogEnforcementPrompt = "";
      guardrailEvents.push({ type: "workflow_required", details: "workflow_catalog_check_released" });
      logAudit("guardrail_flagged", {
        type: "workflow_catalog_check_released",
        toolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
        reason: workflowCatalogSignal.reason,
      }, { sessionId: session.id, severity: "info" });
    }

    const synthesisRequiredInHistory = collapsedHistory.some((message) => isForcedSynthesisSystemMessage(message));
    const userResponseRequiredInHistory = collapsedHistory.some((message) =>
      message.role === "system"
      && typeof message.content === "string"
      && message.content.startsWith("[USER RESPONSE REQUIRED]"),
    );

    if ((synthesisRequiredInHistory || calculatorSpent) && llmResponse.tool_calls.length > 0 && !forcedWorkflowRunThisIteration && !directiveDelegationRequested && !calculationRequested && !calculatorCalled && !onlyShows) {
      // Fix 3: If the prior delegation was a partial/timeout whose surfaced
      // substance is below the usability floor (e.g. 900-char truncation
      // stub), the model's recovery delegation is the correct response —
      // there is no real evidence to synthesize from. Allow ONE retry per
      // turn so the swarm can recover the lost work instead of being locked
      // into "answer from a stub" mode. Subsequent tool calls in the same
      // turn still fall through to the original block-and-synthesize path.
      const junkPriorDelegation = synthesisRequiredRecoveryRetryUsed || calculatorSpent
        ? null
        : findRecentJunkDelegationResult(collapsedHistory);
      // Builder-build exception (audit a438ef4a): right after research, the model itself
      // delegated the BUILD step (content_writer with its own spec) — exactly what the
      // user asked for — and this gate rejected it, only for the corrective-build net to
      // re-do the same build minutes later. When the turn wants an artifact and none has
      // been produced yet, the model's OWN builder delegation is the plan working, not a
      // tool-call loop: let it through once per turn.
      const builderRoleRe = /^(?:content_writer|web_coder|backend_coder)$/i;
      const isBuilderDelegationCall = (toolCall: typeof llmResponse.tool_calls[number]): boolean => {
        if (builderRoleRe.test(toolCall.name)) return true; // agent-name-as-tool shape, rewritten downstream
        if (/^(?:delegate_to_agent|swarm_delegate)$/.test(toolCall.name)) {
          const agentName = typeof toolCall.arguments?.["agentName"] === "string" ? String(toolCall.arguments["agentName"]) : "";
          return builderRoleRe.test(agentName);
        }
        return false;
      };
      const builderBuildCall = !synthesisRequiredBuilderBuildUsed
        && (deliverableIntent.isAppBuild || deliverableIntent.wantsArtifact || relayWaitsForFile)
        && collectTurnArtifactAttachments(session).length === 0
        ? llmResponse.tool_calls.find(isBuilderDelegationCall)
        : undefined;
      if (junkPriorDelegation) {
        synthesisRequiredRecoveryRetryUsed = true;
        logAudit("guardrail_flagged", {
          type: "synthesis_required_recovery_allowed",
          priorAgent: junkPriorDelegation.agentName,
          priorSubstanceChars: junkPriorDelegation.substanceChars,
          priorTerminalState: junkPriorDelegation.terminalState,
          retryToolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
        }, { sessionId: session.id, severity: "info" });
        guardrailEvents.push({ type: "synthesis_required", details: "recovery_retry_allowed" });
        log.info(
          {
            sessionId: session.id,
            priorAgent: junkPriorDelegation.agentName,
            priorSubstanceChars: junkPriorDelegation.substanceChars,
            priorTerminalState: junkPriorDelegation.terminalState,
          },
          "Synthesis-required guardrail granted one recovery retry — prior delegation produced sub-floor evidence",
        );
        // Fall through to normal tool-call processing this iteration.
      } else if (builderBuildCall) {
        synthesisRequiredBuilderBuildUsed = true;
        logAudit("guardrail_flagged", {
          type: "synthesis_required_builder_build_allowed",
          toolName: builderBuildCall.name,
          agentName: typeof builderBuildCall.arguments?.["agentName"] === "string" ? builderBuildCall.arguments["agentName"] : builderBuildCall.name,
        }, { sessionId: session.id, severity: "info" });
        guardrailEvents.push({ type: "synthesis_required", details: "builder_build_allowed" });
        log.info(
          { sessionId: session.id, toolName: builderBuildCall.name },
          "Synthesis-required guardrail allowed the model's own builder delegation — artifact wanted and none built yet",
        );
        // Fall through to normal tool-call processing this iteration.
      } else {
        logAudit("guardrail_flagged", {
          type: "tool_calls_after_synthesis_required",
          toolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
          recoveryRetryUsed: synthesisRequiredRecoveryRetryUsed,
        }, { sessionId: session.id, severity: "warn" });
        guardrailEvents.push({ type: "synthesis_required", details: "post_orchestration_tool_call_rejected" });
        _forcedSynthesisFired = true;
        terminalFinishReason = "synthesis_required_tool_call_rejected";
        // When the orchestration ALREADY produced attached artifacts, the work is
        // DONE — telling the model "research incomplete, write a partial answer"
        // made it relay the deliverable's truncated head as the final message
        // (audit 2445da2e: a completed 4/4-step workflow ended as 1600 chars of
        // the paper's TOC ending in "…"). Pivot to the answer from the evidence, with the files
        // listed and not pasted (agent/citation-honesty.ts buildSynthesisRequiredDirective).
        const rejectedTurnArtifacts = collectTurnArtifactAttachments(session);
        terminalInstructionNamesAttachedFiles = rejectedTurnArtifacts.length > 0;
        endedWithoutCalculation = calculatorSpent && !terminalInstructionNamesAttachedFiles;
        terminalSynthesisInstruction = rejectedTurnArtifacts.length > 0
          ? `THE WORK IS COMPLETE — WRITE THE FINAL ANSWER NOW. The deliverables were already built and are ATTACHED to this message as files. Do NOT call any more tools. Write the final answer ${IN_REPLY_LANGUAGE}: answer any question the request asked, with the specific facts from the evidence above; list each attached file with a one-line description (`
            + rejectedTurnArtifacts.map((artifact) => String(artifact["relativePath"] ?? artifact["filename"] ?? "artifact")).slice(0, 12).join(", ")
            + "); when the files themselves are what was asked for, keep the reply to that list; note anything marked incomplete. Do NOT paste the files' contents into the chat. Nothing more."
          : calculatorSpent
          ? `NO FURTHER CALCULATION CAN RUN IN THIS TURN — WRITE THE FINAL ANSWER NOW. Do NOT call any more tools. Write the answer ${IN_REPLY_LANGUAGE} from the tool results above, with the figures as they stand there. Do NOT work out a figure yourself: where one the request asks for is still to be calculated, give the values it would be worked out from and say plainly that this result is missing.`
          : `RESEARCH INCOMPLETE — WRITE A PARTIAL ANSWER NOW. The delegated research ran out of time before covering all topics. Do NOT call any more tools. Do NOT write raw search snippets or tool-trace text. Instead write a proper user-facing answer ${IN_REPLY_LANGUAGE} that: (1) clearly states the research was incomplete and which topics still need verification, (2) presents every concrete verified fact that IS in the tool results and shared findings above as a structured answer (component names, specs, prices, sources — whatever was found), (3) explicitly marks sections as [unverified — research incomplete], worded in that same language, when no evidence was found for them, and (4) asks the user whether to retry the missing sections. Never dump raw 'Web Search Results for:' blocks. Convert all search snippet evidence into readable prose or a structured list.`;
        opts.onStatus?.({ phase: "synthesizing", message: localizedFixedText(TURN_STATUS.loopStop), iteration: iterationCount });
        log.warn({ sessionId: session.id, toolCalls: llmResponse.tool_calls.map((toolCall) => toolCall.name) }, "Model attempted more tool calls after synthesis was required — forcing synthesis");
        break;
      }
    }

    if (userResponseRequiredInHistory && llmResponse.tool_calls.length > 0 && !forcedWorkflowRunThisIteration && !onlyShows) {
      logAudit("guardrail_flagged", {
        type: "tool_calls_after_user_response_required",
        toolNames: llmResponse.tool_calls.map((toolCall) => toolCall.name),
      }, { sessionId: session.id, severity: "warn" });
      guardrailEvents.push({ type: "synthesis_required", details: "post_orchestration_tool_call_rejected" });
      _forcedSynthesisFired = true;
      terminalFinishReason = "user_response_required_tool_call_rejected";
      terminalSynthesisInstruction =
        "A previous delegated result requires a user response, clarification, authorization, or approval, but the model attempted another tool call. Reject that tool call. Ask the user the required question in one concise message using only the evidence already present above. Do NOT call tools, delegate, search, browse, or promise automatic continuation.";
      opts.onStatus?.({ phase: "synthesizing", message: localizedFixedText(TURN_STATUS.questionStop), iteration: iterationCount });
      log.warn({ sessionId: session.id, toolCalls: llmResponse.tool_calls.map((toolCall) => toolCall.name) }, "Model attempted more tool calls after delegated results required a user response — forcing synthesis");
      break;
    }

    // ── No tool calls — final response ────────────────────────────────────
    // NOTE: do NOT short-circuit on finishReason === "stop" here — many quantized
    // models (LM Studio, Ollama) return finish_reason:"stop" even when they include
    // tool_calls in the same response.  Only treat the turn as complete when there
    // are literally zero tool calls to process.
    if (llmResponse.tool_calls.length === 0) {
      let rawResponse = llmResponse.content ?? "";
      // An empty reply where the answer was to be written from the calculation: asked for once more, and
      // when that is empty as well the held draft is the answer, not "no usable reply".
      if (calculationHeldDraft !== undefined && !rawResponse.trim()) {
        const written = signal.aborted
          ? null
          : await forceSynthesis(session, provider, signal, `The calculator's result is above. Write the complete final answer to the request now ${IN_REPLY_LANGUAGE}, with the figures of that result. Do NOT call tools and do NOT work out further figures yourself.`);
        if (!written?.trim()) return releaseHeldDraft(calculationHeldDraft, "empty_reply_held_draft");
        calculationHeldDraft = undefined;
        rawResponse = written;
      }
      // Trust-the-LLM never-empty guarantee. The routing guardrails below each
      // nudge the model ONCE to use an orchestration/workflow tool. If it still
      // answers tool-free after that nudge, we no longer dead-end the turn into
      // an empty `blocked()` response — we release its draft answer through the
      // normal finalization path (which still runs the security output scan +
      // redactor). Once a terminal decides to release, this flag short-circuits
      // the remaining routing terminals so the draft falls straight through.
      let releasedAfterRoutingNudge = false;
      // Set when a source-sensitive answer is released after the research nudge
      // without any research evidence having been gathered this turn — the
      // answer then gets an explicit unverified caveat (anti-hallucination).
      let releasedWithoutResearchEvidence = false;
      const releaseAfterRoutingNudge = (original: string): void => {
        releasedAfterRoutingNudge = true;
        guardrailEvents.push({ type: "routing_nudge_released", details: original });
        logAudit("guardrail_flagged", {
          type: "routing_nudge_released",
          original,
          reason: "model answered directly after one delegation nudge; releasing draft instead of blocking",
        }, { sessionId: session.id, severity: "info" });
      };
      const unresolvedDelegatedActionInHistory = hasRecentUnresolvedDelegatedAction(session.getHistory());
      const promisedContinuationWithoutTools = looksLikeContinuationPromise(rawResponse);
      const promisedMaintenanceExecutionWithoutTools = requiresMaintenanceDelegation
        && looksLikeMaintenanceExecutionPromise(rawResponse);

      if (!releasedAfterRoutingNudge && promisedMaintenanceExecutionWithoutTools) {
        if (!maintenanceDelegationRetryUsed) {
          maintenanceDelegationRetryUsed = true;
          maintenanceDelegationEnforcementPrompt = [
            "COMPLIANCE CORRECTION: This is follow-up information for an ongoing workflow-authoring maintenance request.",
            "Do NOT claim that you are creating, generating, or delegating the workflow unless this response actually includes the orchestration tool call.",
            "You MUST call an orchestration tool now.",
            "Prefer delegate_to_agent with swarm_maintainer when available.",
            "A tool-free promise to create the workflow is invalid for this turn.",
          ].join(" ");
          guardrailEvents.push({ type: "delegation_required", details: "tool_free_maintenance_answer_rejected" });
          logAudit("guardrail_flagged", {
            type: "tool_free_maintenance_answer_rejected",
            recentWorkflowAuthoringMaintenanceContext,
          }, { sessionId: session.id, severity: "warn" });
          continue;
        }

        releaseAfterRoutingNudge("tool_free_maintenance_answer_rejected");
      }

      // A turn the user directed to an agent answers from that agent's result, and the catalog
      // check does not ask it for a workflow on top: the agent has run by the time a tool-free
      // answer gets here (until then such an answer is replaced by the delegation itself). The
      // answer was rejected with an order to call run_workflow, and a model that obeyed ran the
      // matched job after the agent the user had named (review of d5bc749, 2026-10-08).
      if (!releasedAfterRoutingNudge && workflowCatalogRequired && !workflowCatalogAttemptedThisTurn && directiveAgent === undefined) {
        if (!workflowCatalogRetryUsed) {
          workflowCatalogRetryUsed = true;
          workflowCatalogEnforcementPrompt = [
            "COMPLIANCE CORRECTION: This request is workflow-shaped and reusable workflow tools are available.",
            "Do NOT answer from memory or promise delegation before checking the workflow catalog.",
            ...(workflowCatalogSignal.strongestMatch
              ? [`Strong reusable match: ${workflowCatalogSignal.strongestMatch.name} [${workflowCatalogSignal.strongestMatch.workflowType}].`]
              : []),
            "You MUST call search_workflows or run_workflow now.",
            "If no reusable workflow matches, explain that only after the catalog check completes.",
            "A tool-free answer is invalid for this turn.",
          ].join(" ");
          guardrailEvents.push({ type: "workflow_required", details: "tool_free_workflow_answer_rejected" });
          logAudit("guardrail_flagged", {
            type: "tool_free_workflow_answer_rejected",
            strongestMatch: workflowCatalogSignal.strongestMatch,
            reason: workflowCatalogSignal.reason,
          }, { sessionId: session.id, severity: "warn" });
          continue;
        }

        releaseAfterRoutingNudge("tool_free_workflow_answer_rejected");
      }

      // The same holds for a workflow a catalog search matched earlier in a directed turn. The
      // answer from the named agent's result was rejected with "Call run_workflow now"; a model that
      // obeyed had its run_workflow turned away by the synthesis-required guard, and the turn
      // shipped a forced partial answer in place of the agent-backed one (integration review,
      // 2026-10-08). A scene or job step's answer is not rejected for it either, for the reason
      // given at the check on its tool calls above.
      if (
        !releasedAfterRoutingNudge
        && !workflowCatalogSuppressedForMaintenance
        && !isWorkflowExecutionTurn
        &&
        shouldRequireWorkflowExecutionAfterSearch(workflowSearchMatches)
        && !workflowRunCompletedThisTurn
        && directiveAgent === undefined
      ) {
        if (!workflowExecutionRetryUsed) {
          workflowExecutionRetryUsed = true;
          workflowExecutionEnforcementPrompt = formatWorkflowExecutionPromptFromSearch(workflowSearchMatches);
          guardrailEvents.push({ type: "workflow_required", details: "tool_free_workflow_run_rejected" });
          logAudit("guardrail_flagged", {
            type: "tool_free_workflow_run_rejected",
            workflowMatches: workflowSearchMatches.slice(0, 3),
          }, { sessionId: session.id, severity: "warn" });
          continue;
        }

        releaseAfterRoutingNudge("tool_free_workflow_run_rejected");
      }

      if (promisedContinuationWithoutTools && unresolvedDelegatedActionInHistory && !unresolvedDelegationContinuationRetryUsed) {
        unresolvedDelegationContinuationRetryUsed = true;
        unresolvedDelegationEnforcementPrompt = [
          "COMPLIANCE CORRECTION: The session already contains an unfinished delegated action from a previous turn.",
          "The user's latest message is follow-up guidance for that unfinished work.",
          "Do NOT write that you will now do something unless this response actually includes the tool call.",
          "You MUST either call the required tool or orchestration tool now, or explicitly state that no action is being executed in this turn.",
          "For server administration follow-ups, prefer delegate_to_agent(agentName: \"shell_agent\", task: \"...\") or ops_triage when diagnosis is needed.",
          "A tool-free continuation promise is invalid for this turn.",
        ].join(" ");
        guardrailEvents.push({ type: "delegation_required", details: "tool_free_continuation_promise_rejected" });
        logAudit("guardrail_flagged", {
          type: "tool_free_continuation_promise_rejected",
          serverAccessSensitive: initialDynamicGuidance?.serverAccessSensitive ?? false,
          computerAccessSensitive: initialDynamicGuidance?.computerAccessSensitive ?? false,
        }, { sessionId: session.id, severity: "warn" });
        continue;
      }

      // A run_workflow that returned workflowNotFound is a NO-OP routing miss, not executed
      // orchestration — but _turnToolCallCounts is bumped for every call regardless of success,
      // so counting the raw run_workflow call here made a failed workflow masquerade as real
      // orchestration. That poisoned boolean disabled the entire honesty chain (research
      // enforcement, the unverified caveat, the source-sensitive backstop) for a sourceSensitive
      // turn — letting an answer with fabricated 404 citations + a false "verified against N
      // sources" claim ship with ZERO web/research execution (audit 1303e254). Use only the
      // honest "real execution" signals: a real delegation, or a run_workflow that actually
      // SUCCEEDED (workflowRunCompletedThisTurn, set on result.success).
      const currentTurnHasExecutableOrchestration = delegatedBeyondCalculation()
        || workflowRunCompletedThisTurn;
      // The guards on a tool-free answer below (the research requirement, the ungrounded-claim judge,
      // the regurgitation check) also stand down once a step acted outside: the answer reports that
      // step, and their remedy, a delegation of the person's request, would do it again.
      const turnIsToolFree = !currentTurnHasExecutableOrchestration && !_turnActedOutside;

      if (!releasedAfterRoutingNudge && requiresArtifactDelegation && !currentTurnHasExecutableOrchestration) {
        if (!delegatedResearchRetryUsed) {
          delegatedResearchRetryUsed = true;
          delegatedResearchEnforcementPrompt = [
            "COMPLIANCE CORRECTION: This request asks for a durable downloadable or viewable artifact.",
            "Do NOT paste the full artifact source into chat.",
            "You MUST call an orchestration tool now so a specialist can write/export the artifact file.",
            "For HTML pages, how-to blogs, documentation pages, or static websites, prefer delegate_to_agent with agentName='content_writer'; for a chart or table of numbers already in hand, agentName='chart_designer'.",
            "Ask the specialist to save the file as an artifact and publish the artifact path/download details. The final chat answer should be only a concise summary and artifact reference.",
            "A tool-free artifact dump is invalid for this turn.",
          ].join(" ");
          guardrailEvents.push({ type: "delegation_required", details: "tool_free_artifact_answer_rejected" });
          logAudit("guardrail_flagged", {
            type: "tool_free_artifact_answer_rejected",
            artifactSensitive: initialDynamicGuidance?.artifactSensitive ?? false,
          }, { sessionId: session.id, severity: "warn" });
          opts.onStatus?.({ phase: "guardrail", message: localizedFixedText(TURN_STATUS.artifactRetry), iteration: iterationCount });
          continue;
        }

        releaseAfterRoutingNudge("tool_free_artifact_answer_rejected");
      }

      let autoResearchAnswer: string | null = null;
      // General force-real-research (orchestration.ungroundedFactualAnswerGuard, default off): the
      // no-URL sibling of requiresUrlFetch. The de-lex hardwired sourceSensitive/freshnessSensitive
      // off, so requiresDelegatedResearch is always false — a factual/current-events question can be
      // answered tool-free from training memory and shipped as fact (audit fe496ec5: a fabricated
      // "news von heute" bulletin, zero delegations). Re-arm from a STRUCTURAL draft signal: a
      // substantial, specifics-dense tool-free draft (looksLikeUnsourcedSpecificClaims — a count of
      // number+unit / currency / percent / year / date / code tokens, no topic/language keyword
      // table). Reuses the same reject → autoResearchOnRefusal → grounded-synthesis path below, so it
      // never dead-ends and a released draft still gets the unverified caveat.
      // EXCLUDE answers grounded in the user's OWN retrieved data — an attached CV/profile injected as
      // [DOCUMENT CONTEXT] (documentRagFoundDocs) or shared findings this turn. Such a specifics-dense
      // answer is legitimately grounded, not memory-recited; forcing web research on it would find
      // nothing (private CV is not on the web) and REPLACE a correct grounded answer with a worse one —
      // the exact turn the userOwnFacts prompt guidance tells the model to answer from the retrieved CV.
      // ALSO exclude when the model itself RETRIEVED grounding content this turn via a document/profile
      // tool: search_documents (attached-file RAG) or recall_context (memory/profile facts). Those are
      // CONTENT-retrieval calls, so the specifics are sourced, not fabricated — the over-fire the run
      // repro'd (session d9ed5ea2 t4: a correct search_documents-grounded CV answer force-delegated to a
      // 0-iteration researcher). list_documents is deliberately NOT excluded — listing filenames is not
      // content grounding, so a bare list must not license unsourced specifics. Purely structural
      // (per-turn tool-call counts already tracked in _turnToolCallCounts); this can only make the guard
      // fire LESS, never more.
      // Shared eligibility for BOTH ungrounded-guard tiers: a tool-free draft on an
      // orchestration_only turn that ran NO grounding retrieval this turn (no document RAG, no
      // search_documents / recall_context content call, no shared finding). The structural tier's
      // boolean value is unchanged by factoring this out — same conjunction as before.
      // A knowledge-base read that brought content back is the same kind of grounding as a
      // search_documents call, so its draft is not "unretrieved" either.
      const ungroundedDraftIsUnretrieved = activeMainAssistantToolMode === "orchestration_only"
        && !documentRagFoundDocs
        && (_turnToolCallCounts.get("search_documents") ?? 0) === 0
        && (_turnToolCallCounts.get("recall_context") ?? 0) === 0
        && !_turnRetrievedKnowledgeBaseContent
        && _turnShareFindingCount === 0;
      // Asked at most once a draft, by the calculation check or by the guard after it, whichever needs
      // the answer first. Undefined when it does not apply to the draft or could not be answered.
      let recitedFactsOutcome: Promise<Awaited<ReturnType<typeof decideWithReadout<boolean>>> | undefined> | undefined;
      const judgeRecitedFacts = () => recitedFactsOutcome ??= (async () => {
        const judgeProvider = getChatProviderForTier("routing");
        if (
          getConfig().orchestration?.semanticUngroundedFactualGuard !== true
          || !ungroundedDraftIsUnretrieved
          || !turnIsToolFree
          || releasedAfterRoutingNudge
          || rawResponse.trim().length < UNGROUNDED_JUDGE_MIN_CHARS
          || (!judgeProvider && !layaConfigured())
        ) return undefined;
        try {
          // Laya reads the question and the draft clipped to its window; decisions/decide.ts says
          // when its answer replaces the routing-tier judge's. What the judge reads beside them it does
          // not get: with it, kev-4b missed 18 of 35 drafts with one recited sentence instead of 12.
          return await decideWithReadout<boolean>({
            point: UNGROUNDED_DRAFT,
            state: { question: userMessage.slice(0, 800), draft: rawResponse.slice(0, 2_400) },
            languageOf: userMessage,
            sessionId: session.id,
            signal,
            incumbent: async (decisionSignal) => {
              if (!judgeProvider) return undefined;
              // Labelled like the up-front judge (review of the thinking-off verdicts, D4).
              const verdictRaw = (await runWithCallAttribution({ callSite: "routing_tier", agentName: "ungrounded_claim_judge" }, () =>
                judgeProvider.complete(buildUngroundedClaimJudgeMessages(
                  personsWords(),
                  rawResponse,
                  draftSources(session.getHistory(), {
                    digest: session.getEarlierSummary(),
                    remembered: rememberedAtTurnStart,
                    shown: shownAtTurnStart,
                  }),
                ), [], AbortSignal.any([signal, decisionSignal])))).content ?? "";
              return JUDGE_ANSWER_TOKEN_RE.test(verdictRaw) ? parseUngroundedClaimVerdict(verdictRaw) : undefined;
            },
            toKey: (ungrounded) => (ungrounded ? "yes" : "no"),
            fromKey: (key) => key === "yes",
            readout: { provider: judgeProvider, agentName: "ungrounded_claim_judge" },
          });
        } catch (err) {
          log.debug({ err, sessionId: session.id }, "Semantic ungrounded-claim judge failed — relying on structural tier");
          return undefined;
        }
      })();

      // THE MODEL DOES NOT CALCULATE (orchestration.calculationGuard, agent/calculation-guard.ts). A
      // draft with a figure nothing in the turn contains is read by a judge; when the figure was
      // worked out, the calculator gets the request in place of the draft, and the answer is written
      // from what its function returned. Asked before the check for unsourced specifics below, whose
      // counter took the results of a calculation for facts recited from memory and sent the person's
      // own arithmetic to the web researcher (session of 2026-12-22, a heat calculation). A turn that
      // has to research does that first, and so does a draft that calculates with prices it recited:
      // the calculator cannot look one up. The figures of the researched answer are read here again.
      // The draft is given up only for a run that can still happen (calculatorMayRun). A turn narrowed
      // to certain agents may still use the calculator (tools/delegation-limits.ts agentPermitted).
      // Where the calculator has delivered, a figure of the model's own is a remark beside the result: one
      // short function works them out, and the calculator is ordered only for what that leaves open.
      const calculationInHand = calculatorDelivered(session.getHistory());
      const calculationMayBeOrdered = calculationDispatchId === undefined
        && allowedToolNameSet.has("delegate_to_agent")
        && calculatorMayRun();
      if (
        (calculationInHand || calculationMayBeOrdered)
        // A held draft the runtime gives out itself has its note.
        && runtimeAnswer === undefined
        && getConfig().orchestration?.calculationGuard === true
        && !(requiresUrlFetch && turnIsToolFree)
        && !(requiresDelegatedResearch && !_turnRetrievedKnowledgeBaseContent && turnIsToolFree)
        && !signal.aborted
        && getConfig().subAgents[CALCULATOR_AGENT] !== undefined
        && !userResponseRequiredInHistory
      ) {
        const ledger = ledgerOfTurn([
          { role: "user", content: userMessage },
          ...session.getHistory(),
          ...withoutWritten(messages.slice(1), session.getHistory()),
        ]);
        const figures = ledger.unaccounted(rawResponse);
        const connected = calculationServiceConnected();
        const calculated = figures.length > 0 && connected
          ? await judgeCalculatedDraft(
              getChatProviderForTier("routing"),
              { request: userMessage, draft: rawResponse, figures },
              { sessionId: session.id, signal },
            ).catch((err: unknown) => {
              log.debug({ err, sessionId: session.id }, "Calculated-draft judge failed — the draft stands");
              return undefined;
            })
          : undefined;
        if (figures.length > 0 && !connected) {
          log.warn({ sessionId: session.id, figures: figures.length }, "Calculation service not connected — the figures of this answer were not checked");
        }
        const recheck = calculated === true && calculationInHand
          ? await recheckFigures(
              getChatProviderForTier("routing"),
              calculationRunner(toolContext),
              {
                request: [userMessage, ...addedByPerson(toolContext.turnUserWords)].join("\n\n"),
                ...toolContext.turnUserWords?.given?.(),
                answer: rawResponse,
                known: resultsOfTurn(session.getHistory()),
                ledger,
              },
              { signal },
            ).catch((err: unknown) => {
              log.debug({ err, sessionId: session.id }, "The figures beside a calculation could not be worked out");
              return undefined;
            })
          : undefined;
        const settled = recheck !== undefined && recheck.left.length === 0;
        recomputedFigures = recheck?.confirmed ?? [];
        if (calculated === true && calculationInHand) {
          logAudit("guardrail_flagged", {
            type: "figures_beside_calculation",
            figures: figures.length,
            settled,
            ...(recheck ? { confirmed: recheck.confirmed.length, assumed: recheck.assumed.length, wrong: recheck.wrong.length, left: recheck.left.length } : {}),
          }, { sessionId: session.id, channel: session.channel, severity: settled ? "info" : "warn" });
        }
        if (calculated === true && calculationInHand && (settled || !calculationMayBeOrdered)) {
          if (!settled) rawResponse = withEstimatedNote(rawResponse, recheck);
        } else if (calculated === true && calculationMayBeOrdered && (await judgeRecitedFacts())?.value !== true) {
          const dispatch = buildCalculationDelegation(userMessage, session.getHistory(), { priorUserRequest, priorAssistantAnswer });
          calculationDispatchId = `${CALCULATION_CALL_ID_PREFIX}${randomUUID()}`;
          calculationHeldDraft = rawResponse;
          calculationHeldRecheck = calculationInHand ? { recheck } : undefined;
          calculationReturned = undefined;
          runtimeDispatchDocuments = dispatch.documents ? { toolCallId: calculationDispatchId, documents: dispatch.documents } : undefined;
          pendingRuntimeCall = { id: calculationDispatchId, name: "delegate_to_agent", arguments: dispatch.arguments };
          // One iteration for the delegation and one for the answer from it, even at the cap.
          iterationCeiling = Math.max(iterationCeiling, iterationCount + 2);
          logAudit("guardrail_flagged", {
            type: "calculated_draft_delegated",
            figures: figures.length,
            draftChars: rawResponse.length,
            toolFree: turnIsToolFree,
            iteration: iterationCount,
          }, { sessionId: session.id, channel: session.channel, severity: "info" });
          guardrailEvents.push({ type: "delegation_required", details: "calculated_draft_delegated" });
          opts.onStatus?.({ phase: "guardrail", message: localizedFixedText(TURN_STATUS.calculation), iteration: iterationCount });
          continue;
        }
      }

      const structuralTierFired = getConfig().orchestration?.ungroundedFactualAnswerGuard === true
        && ungroundedDraftIsUnretrieved
        // The figures of a calculation look like a recited data sheet to a counter.
        && _turnCalculatorDelegations === 0
        // Specifics the user supplied in this conversation, and today's date, do not count: a note
        // written from the user's own notes and dated today is not recited from memory (a SOAP note
        // from "Fieber bis 38,5, RR 135/85" was rejected and drafted again: 23 s more for the same note).
        && looksLikeUnsourcedSpecificClaims(rawResponse, suppliedSpecificsText([
          ...session.getHistory()
            .filter((message) => message.role === "user" && typeof message.content === "string")
            .slice(-50)
            .map((message) => message.content as string),
          userMessage,
        ]));
      let requiresUngroundedFactualResearch = structuralTierFired;
      // SEMANTIC tier (orchestration.semanticUngroundedFactualGuard, default off): the structural
      // counter is blind to prose/named-entity fabrication (a wrong operator or "how a particular real
      // system works" claim carries zero fact-shape tokens — audit 57c99128, the DK-deposit answer).
      // So a routing-tier judge reads the question + tool-free draft, beside what was said before and what
      // the calculator returned, and decides whether it asserts specific unverified external facts. Same
      // reject → autoResearch path below, so it never dead-ends. It is asked when the counter fired too, and its answer stands: a count of numbers
      // cannot tell a recited price from the person's own values, a recipe or a worked example, and
      // on 20 drafts (2026-12-22) it fired on 7 of the 14 that needed no source while the judge was
      // wrong on 3, and every recited fact the count caught, the judge caught too. Bounded: only a substantial tool-free
      // ungrounded draft; fail-SAFE to the counter's answer on any judge error or parse miss.
      const recitedFacts = await judgeRecitedFacts();
      if (recitedFacts?.value === false && structuralTierFired) {
        requiresUngroundedFactualResearch = false;
        logAudit("guardrail_flagged", {
          type: "ungrounded_counter_overruled",
          ...(recitedFacts.decidedBy === "laya" ? { decidedBy: "laya" } : {}),
        }, { sessionId: session.id, severity: "info" });
      }
      if (recitedFacts?.value === true) {
        requiresUngroundedFactualResearch = true;
        logAudit("guardrail_flagged", {
          type: "semantic_ungrounded_factual_detected",
          ...(recitedFacts.decidedBy === "laya" ? { decidedBy: "laya" } : {}),
        }, { sessionId: session.id, severity: "info" });
      }
      // A knowledge-base read that brought content back satisfies the research requirement, as it
      // does for mustOrchestrateBeforeAnswering. It does not satisfy requiresUrlFetch: the page the
      // user linked is still unread.
      if (!releasedAfterRoutingNudge && ((requiresDelegatedResearch && !_turnRetrievedKnowledgeBaseContent) || requiresUrlFetch || requiresUngroundedFactualResearch) && turnIsToolFree) {
        if (!delegatedResearchRetryUsed) {
          delegatedResearchRetryUsed = true;
          // Only the ungrounded-claim check fired: the draft states specifics no tool returned, and
          // nothing says they are on the web. They may be the user's own (a mailbox, a calendar, a
          // file), which a web researcher cannot reach. Pinning the researcher with the bare follow-up
          // as its task sent "summarize the last two" to it; it read nothing and invented both mails
          // (session 56d4f3e4). So name no agent and rewrite no delegation here: the orchestrator
          // picks the specialist that holds the facts. The refusal backstop below still applies.
          const ungroundedClaimsOnly = requiresUngroundedFactualResearch
            && !requiresUrlFetch
            && !(requiresDelegatedResearch && !_turnRetrievedKnowledgeBaseContent);
          const route: RequiredResearchFallbackRoute | null = ungroundedClaimsOnly
            ? null
            : requiredResearchFallbackRoute ?? buildRequiredResearchFallbackRoute(researchSubject, initialDynamicGuidance, allowedToolNameSet, opts.allowedAgents);
          if (route) {
            requiredResearchFallbackRoute = route;
            searchAgentsNoMatchFallbackPrompt ||= buildSearchAgentsNoMatchFallbackPrompt(route);
          }
          // URL-fetch path (structural URL trigger, no source-sensitive research classification):
          // a GENERAL nudge that forces the page to be READ before answering — never overfit to a
          // topic/host (any http(s) URL). The research path keeps its own nudge below.
          delegatedResearchEnforcementPrompt = (requiresUrlFetch && !requiresDelegatedResearch)
            ? [
                "COMPLIANCE CORRECTION: The user's message references a web page by URL.",
                "You have NOT fetched it this turn. Do NOT describe, summarize, quote, or evaluate the page's contents from memory — that is fabrication.",
                "Delegate now (e.g. delegate_to_agent with researcher) to fetch and read the URL, THEN answer strictly from what it actually returns.",
                "If you genuinely cannot fetch it, say so plainly instead of inventing its contents.",
                "A tool-free answer that speaks to the URL's content is invalid for this turn.",
              ].join(" ")
            : ungroundedClaimsOnly
            ? [
                "COMPLIANCE CORRECTION: Your draft states specifics that no tool returned in this turn.",
                "Do NOT answer from memory, and do NOT fill in what earlier results only named or listed.",
                "Delegate now to the specialist that holds these facts: the one that reads the user's mail, calendar, or files when they are the user's own, a research agent when they are public.",
                "Then answer strictly from what it returns; if they cannot be retrieved, say so plainly.",
              ].join(" ")
            : route
            ? buildSearchAgentsNoMatchFallbackPrompt(route)
            : [
                "COMPLIANCE CORRECTION: This request requires specialist-agent orchestration.",
                "Do NOT answer directly from memory.",
                "You MUST call an orchestration tool now instead of writing a natural-language answer.",
                "For a simple web lookup, prefer delegate_to_agent with researcher.",
                "For broader multi-step online research, hardware/product verification, component recommendations, or source-backed reports, prefer delegate_to_agent with mission_coordinator. Use web_task_coordinator only for live single-shot lookups or browser-heavy workflows.",
                "A tool-free answer before delegation is invalid for this turn.",
              ].join(" ");
          guardrailEvents.push({ type: "delegation_required", details: "tool_free_research_answer_rejected" });
          logAudit("guardrail_flagged", {
            type: "tool_free_research_answer_rejected",
            freshnessSensitive: initialDynamicGuidance?.freshnessSensitive ?? false,
            sourceSensitive: initialDynamicGuidance?.sourceSensitive ?? false,
          }, { sessionId: session.id, severity: "warn" });
          opts.onStatus?.({ phase: "guardrail", message: localizedFixedText(TURN_STATUS.researchRetry), iteration: iterationCount });
          continue;
        }

        // Source-sensitive turn, model refused to delegate even after the nudge.
        // Operator policy (orchestration.autoResearchOnRefusal): do NOT ship a
        // training-data answer — auto-run ONE research delegation and synthesize from
        // the gathered findings; fall back to the caveated draft only if that yields
        // nothing. Enforces the source-sensitive correctness invariant without
        // dead-ending (audit bdbace34: a hardware build shipped fabricated mic specs
        // with zero delegations after the single nudge release).
        const autoRoute = (effectiveOrchestration().autoResearchOnRefusal && !signal.aborted)
          ? (requiredResearchFallbackRoute ?? buildRequiredResearchFallbackRoute(researchSubject, initialDynamicGuidance, allowedToolNameSet, opts.allowedAgents))
          : null;
        if (autoRoute) {
          logAudit("guardrail_flagged", {
            type: "source_sensitive_auto_research_delegated",
            tool: autoRoute.toolName,
            agent: autoRoute.label,
          }, { sessionId: session.id, severity: "warn" });
          opts.onStatus?.({ phase: "guardrail", message: localizedFixedText(TURN_STATUS.autoResearch), iteration: iterationCount });
          try {
            await executeVisibleTool(opts, `autoresearch_${Date.now().toString(36)}`, autoRoute.toolName, autoRoute.args, toolContext);
            _turnDelegationCount += 1;
          } catch (err) {
            log.warn({ err, sessionId: session.id }, "Auto-research delegation on refusal failed");
          }
          const autoEvidence = await getSharedFactsEvidenceForFinalSynthesis(session.id);
          const autoDelegateEvidence = findRecentDelegateEvidence(session.getHistory(), { scopeToCurrentTurn: true });
          const recovery = chooseBetterRecoveryEvidence(autoDelegateEvidence, autoEvidence, { preferHigherScore: true });
          if (recovery && !looksLikeWeakRecoveryEvidence(recovery.evidence)) {
            const synthesized = await forceSynthesis(
              session,
              provider,
              signal,
              "WEB RESEARCH RESULTS — synthesize the final answer now. A research specialist gathered the findings below for the user's request. "
              + `Write the complete answer ${IN_REPLY_LANGUAGE}, grounded ONLY in these findings and this conversation's tool results. `
              + "Do not invent any specifics — names, numbers, dates, sources, or claims — beyond the findings; mark anything the findings do not cover as still to verify.\n"
              + "Findings:\n" + recovery.evidence.slice(0, 6_000),
            );
            const candidate = synthesized ? sanitizeUserFacingAssistantResponse(synthesized, 0) : null;
            autoResearchAnswer = candidate && candidate.trim().length >= shortestAnswer(200)
              ? candidate
              : formatSourceSensitiveEvidenceBackstop(recovery.evidence);
            logAudit("guardrail_flagged", {
              type: "source_sensitive_auto_research_synthesized",
              evidenceItems: recovery.itemCount,
              evidenceLength: recovery.evidence.length,
              synthesized: Boolean(candidate && candidate.trim().length >= shortestAnswer(200)),
            }, { sessionId: session.id, severity: "warn" });
          }
        }

        if (!autoResearchAnswer) {
          releaseAfterRoutingNudge("tool_free_research_answer_rejected");
          // No delegation/orchestration ran and no findings were shared, yet the
          // turn is source/freshness-sensitive — the released draft is unverified.
          if (!currentTurnHasExecutableOrchestration && _turnShareFindingCount === 0) {
            releasedWithoutResearchEvidence = true;
          }
        }
      }

      // Normal-completion regurgitation guard. The model answered tool-free and
      // the draft is a near-verbatim copy of an EARLIER assistant answer, while
      // NOTHING was delegated/built this turn — shipping it re-prints the prior
      // turn's deliverable as if the user's NEW request had been carried out.
      // The terminal-path guard below only covers blocked/synthesis/max-iteration
      // finishes, so a clean `stop` slipped straight through (audit c97a9907 turn 3:
      // "jetzt erstelle mir die webapp-lernplattform" → 0 tool calls, the entire
      // prior curriculum re-pasted verbatim). High-bar duplicate detector + the
      // "no orchestration this turn" gate keep this off legitimate direct answers.
      // "Send me that again, with a line on how to post it" is answered by the earlier text, so where
      // nothing says that something is to be built, repeated-answer-judge.ts decides.
      if (
        !autoResearchAnswer
        && turnIsToolFree
        && _turnCalculatorDelegations === 0
        && looksLikeRegurgitatedPriorAnswer(rawResponse, session.getHistory())
        && (deliverableIntent.wantsArtifactMutation
          || !await repeatWasAskedFor(getChatProviderForTier("routing"), personsWords(), rawResponse, signal))
      ) {
        logAudit("guardrail_flagged", {
          type: "tool_free_regurgitated_prior_answer",
          finishReason: llmResponse.finishReason,
          draftLength: rawResponse.length,
        }, { sessionId: session.id, channel: session.channel, severity: "warn" });
        const honest = await forceSynthesis(
          session, provider, signal,
          "Your draft re-pasted an earlier turn's answer almost verbatim, which falsely implies the user's NEW request in THIS turn was already carried out — but this turn neither produced nor delegated anything. Do NOT ship that stale copy. "
          + `Reply briefly and honestly ${IN_REPLY_LANGUAGE}: state that the requested deliverable was NOT built or changed in this turn, and offer to delegate it now to the right specialist (for an HTML/web learning app, content_writer or web_coder). `
          + "Do NOT re-paste the earlier answer, do NOT invent a file path, and do NOT claim a success you cannot point to in this turn's own results.",
        );
        const honestClean = honest ? sanitizeUserFacingAssistantResponse(honest, iterationCount) : null;
        rawResponse = (honestClean && honestClean.trim().length > 0 && !isExecutionChatterOnly(honestClean) && !looksLikeRegurgitatedPriorAnswer(honestClean, session.getHistory()))
          ? honestClean
          : "Ich habe die Lernplattform/das Artefakt in diesem Schritt nicht tatsächlich gebaut und gebe die vorherige Antwort nicht erneut als erledigt aus. Bestätige kurz, dann delegiere ich den Bau an den passenden Spezialisten (content_writer bzw. web_coder).\n\nI did not actually build the platform/artifact this turn and won't re-post the previous answer as if it were done. Confirm and I'll delegate the build to the right specialist (content_writer / web_coder).";
      }

      // Output guardrail scan
      const outputScan = scanOutput(rawResponse);
      const effectiveToolIterations = promisedContinuationWithoutTools && unresolvedDelegatedActionInHistory
        ? Math.max(iterationCount, 1)
        : iterationCount;
      // Terminal response-guard run (unverified caveat → citation-honesty guard → false-completion
      // → general/source-sensitive evidence backstops → risk-gated QA → QA-delivery loop →
      // deliverable-consistency gate → completion QA gate → output redaction → zero-work
      // fabrication guard → last-line honesty banner) — extracted verbatim to
      // agent/turn-finalize-guards.ts (god-file seam). It finalizes rawResponse and produces the
      // user-facing finalResponse; the two QA gates + finalizer + the corrective closures are
      // passed as callbacks (the module never imports runtime.js). guardrailEvents is mutated in
      // place and the shared delegation counter is bumped through incrementDelegationCount, so the
      // rest of the turn reads that state back exactly as the inline original left it.
      const terminalGuardCtx: TerminalGuardContext = {
        signal,
        session,
        // Scopes the guard's disk evidence to what THIS turn left, in a generated/ zone
        // shared by every turn the deployment has ever run.
        turnStartedAtMs: turnStartedAt,
        provider,
        userMessage,
        toolContext,
        toolSteps: opts,
        deliverableIntent,
        initialDynamicGuidance,
        rawResponse,
        iterationCount,
        effectiveToolIterations,
        terminalFinishReason,
        toolCallsRequested,
        currentTurnHasExecutableOrchestration,
        forcedSynthesisFired: _forcedSynthesisFired,
        consecutiveDelegationFailures: _consecutiveDelegationFailures,
        turnToolCallCounts: _turnToolCallCounts,
        turnShareFindingCount: _turnShareFindingCount,
        turnKnowledgeBaseSourceUrls: _turnKnowledgeBaseSourceUrls,
        workflowRunCompletedThisTurn,
        releasedWithoutResearchEvidence,
        autoResearchAnswer,
        upfrontSourceSensitive,
        outputScan,
        getTurnDelegationCount: () => _turnDelegationCount,
        getTurnCalculatorDelegationCount: () => _turnCalculatorDelegations,
        getQaCorrectiveBuildUsed: () => qaCorrectiveBuildUsed,
        incrementDelegationCount: () => { _turnDelegationCount += 1; },
        guardrailEvents,
        finalizeUserFacingAssistantResponse,
        forceSynthesis,
        collectTurnArtifactAttachments,
        elsewhere,
        runQaDeliveryGate: runQaDeliveryGateForTurn,
        runDeliverableConsistencyGate,
        runCorrectiveBuild,
        runCorrectiveReroute,
        logWarn: (obj, msg) => log.warn(obj, msg),
        scorecardSignals: turnQualitySignals,
      };
      // A message the person steers in while the answer is being polished makes the polish moot:
      // it reworks an answer they have just redirected. Nothing drains steering in this phase, so
      // the message used to wait until the polish was done and then went out as a turn of its own
      // (session 04d6ccd2: a correction typed 9 min into the turn sat through a 91 s rewrite of the
      // off-target answer). Now it ends the polish — the model call in flight too — and the loop
      // reads it: the draft stays in the transcript as the part before the cut, and the turn goes
      // on from there. Only while the loop can still take a step; past its ceiling the message is
      // handed back as before.
      const steeringCut = new AbortController();
      const watchSteering = (getConfig().orchestration?.midTurnSteering ?? true) && iterationCount + 1 < iterationCeiling;
      const stopWatching = watchSteering
        ? turnSteeringManager.whenQueued(session.id, opts.steeringToken, () => steeringCut.abort())
        : () => {};
      const guardEventsBefore = guardrailEvents.length;
      const qualityBefore = { ...turnQualitySignals };
      const guardsStartedAt = Date.now();
      let finalResponse: string;
      try {
        // A message already waiting (typed while the answer streamed) skips the polish outright.
        finalResponse = steeringCut.signal.aborted ? "" : await runWithSteeringInterrupt(steeringCut.signal, () => applyTerminalResponseGuards({
          ...terminalGuardCtx,
          signal: watchSteering ? AbortSignal.any([signal, steeringCut.signal]) : signal,
        }));
      } catch (err) {
        if (!steeringCut.signal.aborted || signal.aborted) throw err;
        finalResponse = "";
      } finally {
        stopWatching();
      }
      if (steeringCut.signal.aborted && !signal.aborted) {
        // What the cut polish did is not this turn's record: its events and its QA state described
        // an answer that is now a draft. The turn's last answer runs the guards again.
        guardrailEvents.length = guardEventsBefore;
        for (const key of Object.keys(turnQualitySignals)) {
          if (!(key in qualityBefore)) delete (turnQualitySignals as unknown as Record<string, unknown>)[key];
        }
        Object.assign(turnQualitySignals, qualityBefore);
        const draft = sanitizeUserFacingAssistantResponse(autoResearchAnswer ?? rawResponse, iterationCount);
        if (draft.trim()) session.addMessage({ role: "assistant", content: draft });
        logAudit("turn_steering_polish_cut", {
          iteration: iterationCount,
          polishMs: Date.now() - guardsStartedAt,
          draftChars: draft.trim().length,
        }, { sessionId: session.id, channel: session.channel, severity: "info" });
        iterationCount++;
        continue;
      }

      // Clean-success terminal tail extracted to turn-success-finalize.ts (god-file
      // seam): persist state, emit turn_performance/message_sent/turn_scorecard, fire
      // the post-turn learning signals, and return the TurnOutput. Behavior-preserving.
      return finalizeSuccessfulTurn({
        session,
        finalResponse,
        persistTurnState: persistAssistantTurnState,
        getTurnSwarmState,
        turnStartedAt,
        firstModelResponseMs,
        llmCalls,
        llmTimeMs,
        toolCallsRequested,
        toolExecutionTimeMs,
        lastPromptMetrics,
        finishReason: llmResponse.finishReason,
        iterationCount,
        totalUsage,
        delegationCount: _turnDelegationCount,
        shareFindingCount: _turnShareFindingCount,
        forcedSynthesisFired: _forcedSynthesisFired,
        consecutiveDelegationFailures: _consecutiveDelegationFailures,
        sharedFindingsThisTurn,
        freshnessSensitive: initialDynamicGuidance?.freshnessSensitive ?? false,
        injectedSkillSlugs,
        heldOutSkillSlugs,
        injectedTrajectoryIdentity: shownTrajectoryIdentity,
        userMessage,
        guardrailEvents,
        artifactCount: collectTurnArtifactAttachments(session).filter((artifact) => artifact["isDirectory"] !== true).length,
        qualitySignals: turnQualitySignals,
        delegatedFiguresUnobserved: _turnDelegatedFiguresUnobserved,
      });
    }

    // ── Assistant text repetition detection ────────────────────────────────
    // If the LLM regenerates nearly identical text across iterations while also
    // requesting tool calls, it is stuck in a regeneration loop.  Break early.
    // Only update _lastAssistantContent when the model actually produced text;
    // tool-only iterations (content=null) should NOT reset the comparison.
    // Whitespace-only content (e.g. "\n\n" left after stripping Qwen3 thinking
    // tags) is not meaningful text — skip the check to avoid false positives.
    if (llmResponse.content && llmResponse.content.trim() && iterationCount >= 2) {
      if (_lastAssistantContent) {
        const curPrefix = llmResponse.content.slice(0, 200);
        const prevPrefix = _lastAssistantContent.slice(0, 200);
        if (curPrefix === prevPrefix) {
          logAudit("tool_loop_detected", {
            reason: "assistant_text_repetition",
            iterations: iterationCount,
            contentPrefix: curPrefix.slice(0, 100),
          }, { sessionId: session.id, severity: "warn" });
          log.warn({ iterationCount }, "Assistant text repeated across iterations — forcing synthesis");
          break; // falls through to forceSynthesis below
        }
      }
      _lastAssistantContent = llmResponse.content;
    }

    // ── Process tool calls ────────────────────────────────────────────────

    session.addMessage({
      role: "assistant",
      content: llmResponse.content,
      tool_calls: llmResponse.tool_calls.map(tc => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
      })),
    });
    // The turn reaches for its tools: the bridge line (agent/turn-progress.ts), held back for a
    // moment so a quick lookup posts none. A response that records a plan posts the plan instead.
    if (progress && !llmResponse.tool_calls.some((call) => call.name === "record_plan")) {
      progress.scheduleBridge({
        kind: "bridge",
        request: opts.userWords ?? userMessage,
        reachingFor: progressBridgeTargets(llmResponse.tool_calls),
      });
    }

    const toolResultMessages: Array<LLMMessage & { metadata?: Record<string, unknown> }> = [];
    const calculatedBefore = _turnCalculatorDelegations;
    const delegatedElsewhereBefore = _turnDelegationCount - _turnCalculatorDelegations;
    let workflowExecutionCorrectionPending = false;
    let workflowExecutionCorrectionExhausted = false;
    // What else this response asked for, for a tool that acts on the response's behalf: record_plan
    // folds the plan's execution into its own call only when it was the response's one call
    // (orchestration.planRoundFold, ToolContext.responseToolCalls).
    toolContext.responseToolCalls = llmResponse.tool_calls.map((call) => call.name);
    toolContext.modelResponse = llmResponse;
    // The tail asked for a plan before acting, and with this response's calls the turn has still only
    // searched: a strong routing match names the agent for the plan's delegate steps instead of
    // saying to delegate now (ToolContext.planFirstPending). Counted as the next iteration's nudge
    // counts them. planFirstPending holds only while the nudge is in this prompt, which is on
    // iterations 0 and 1, so from iteration 2 a strong match says to delegate now again.
    toolContext.planFirstPending = planFirstPending && turnIsStillDiscovering(
      llmResponse.tool_calls.reduce(
        (tally, call) => tally.set(call.name, (tally.get(call.name) ?? 0) + 1),
        new Map(_turnToolCallCounts),
      ),
      _turnDelegationCount,
    );

    // Beside a stage, a delegation that goes round in circles ends in the assistant's own sentence and
    // not in the specialist's text (buildDelegationLoopResponse), at the same moment as in a chat.
    let delegationLooped = false;
    for (const tc of llmResponse.tool_calls) {
      if (signal.aborted) break;

      if (requiredResearchFallbackRoute && (tc.name === "search_agents" || tc.name === "list_agents")) {
        const originalTool = tc.name;
        tc.name = requiredResearchFallbackRoute.toolName;
        tc.arguments = { ...requiredResearchFallbackRoute.args };
        logAudit("tool_call_recovered", {
          originalTool,
          rewrittenTo: requiredResearchFallbackRoute.toolName,
          reason: "search_agents_no_match_fallback",
          recoveredAgentName: requiredResearchFallbackRoute.label,
          noMatchCount: searchAgentsNoMatchCount,
        }, { sessionId: session.id, severity: "warn" });
        guardrailEvents.push({ type: "tool_recovered", details: `${originalTool}:search_agents_no_match_fallback` });
      }

      toolCallsRequested += 1;
      // F29: Count delegation and share_finding calls for the turn scorecard. The call-time half of
      // the tail (agent/turn-tool-contribution.ts) — shared with the plan executor, so a step it
      // dispatches counts exactly as the same call would here.
      const contribution = toolCallContribution(tc.name);
      const countedAsCalculator = contribution.delegations > 0 && isDelegationToAgent(tc, CALCULATOR_AGENT);
      if (contribution.delegations > 0) {
        _turnDelegationCount += contribution.delegations;
        if (countedAsCalculator) _turnCalculatorDelegations += contribution.delegations;
      } else if (tc.name === "share_finding") {
        _turnShareFindingCount += 1;
        // G33: Collect finding text for trajectory cache
        const findingText = typeof tc.arguments?.["finding"] === "string"
          ? (tc.arguments["finding"] as string).slice(0, 500)
          : typeof tc.arguments?.["content"] === "string"
            ? (tc.arguments["content"] as string).slice(0, 500)
            : "";
        if (findingText) sharedFindingsThisTurn.push(findingText);
      }
      const nextToolCallCount = (_turnToolCallCounts.get(tc.name) ?? 0) + 1;
      _turnToolCallCounts.set(tc.name, nextToolCallCount);
      const perTurnToolLimit = getPerTurnToolCallLimit(tc.name);

      if (perTurnToolLimit && nextToolCallCount > perTurnToolLimit) {
        logAudit("tool_call_blocked", {
          tool: tc.name,
          reason: "per_turn_limit",
          limit: perTurnToolLimit,
          attemptedCallNumber: nextToolCallCount,
        }, {
          sessionId: session.id,
          severity: "warn",
        });
        guardrailEvents.push({ type: "tool_blocked", details: `${tc.name}:per_turn_limit` });

        const limitMessage = `Error: Tool '${tc.name}' call limit (${perTurnToolLimit}) reached for this turn. Stop calling this tool and synthesize your findings or ask the user for the missing information directly.`;
        if (opts.onToolResult) opts.onToolResult(tc.id, tc.name, limitMessage);

        if (tc.name === "delegate_to_agent" && opts.stage) delegationLooped = true;
        else if (tc.name === "delegate_to_agent") {
          const finalResponse = buildDelegationLoopResponse(session, _lastToolResultByName.get(tc.name) ?? "", "limit");
          persistAssistantTurnState(session, finalResponse, getTurnSwarmState());

          const performance = buildTurnPerformanceMetrics({
            turnStartedAt,
            firstModelResponseMs,
            llmCalls,
            llmTimeMs,
            toolCallsRequested,
            toolExecutionTimeMs,
            lastPromptMetrics,
            completionChars: finalResponse.length,
            finishReason: "delegate_loop_terminated",
            blocked: false,
            toolIterations: iterationCount,
          });

          logAudit("turn_performance", { ...performance, usage: totalUsage }, {
            sessionId: session.id,
            channel: session.channel,
            severity: "info",
          });

          logAudit("message_sent", { length: finalResponse.length, toolCalls: iterationCount, usage: totalUsage, performance }, {
            sessionId: session.id,
            channel: session.channel,
            severity: "info",
          });

          return earlyReturnLearning({
            response: finalResponse,
            toolCallsExecuted: iterationCount,
            guardrailEvents,
            usage: totalUsage,
            blocked: false,
            swarmState: getTurnSwarmState(),
            performance,
            qualityScorecard: buildCurrentTurnScorecard(finalResponse.length, "delegate_loop_terminated"),
          });
        }

        toolResultMessages.push({
          role: "tool",
          content: limitMessage,
          tool_call_id: tc.id,
        });
        continue;
      }

      // Rate limit tool calls
      const toolRl = await checkRateLimit(session.id, "tool_call");
      if (!toolRl.allowed) {
        const rateLimitMessage = "Error: Rate limit exceeded for tool calls. Please reduce frequency.";
        if (opts.onToolResult) opts.onToolResult(tc.id, tc.name, rateLimitMessage);
        toolResultMessages.push({
          role: "tool",
          content: rateLimitMessage,
          tool_call_id: tc.id,
        });
        continue;
      }

      if (!allowedToolNameSet.has(tc.name)) {
        // ── Agent-name-as-tool recovery ──────────────────────────────────────
        // Local LLMs sometimes call "computer_use_agent(...)" as if it were a
        // tool, instead of delegate_to_agent(agentName: "computer_use_agent").
        // If the unrecognised tool name matches a configured sub-agent AND
        // delegate_to_agent is available, silently rewrite the call.
        const knownAgents = getConfig().subAgents ?? {};
        if (tc.name in knownAgents && allowedToolNameSet.has("delegate_to_agent")) {
          const recoveredAgentName = tc.name;
          const recoveredTask = deriveDelegationTaskFromArgs(tc.arguments);
          if (!recoveredTask) {
            // The model named a sub-agent as a tool but supplied no usable task
            // (empty or malformed arguments). Do NOT fabricate a task by
            // stringifying the raw arguments — that previously delegated the
            // literal `{"_parse_error":true,"_raw":""}` sentinel. Reject so the
            // model retries with a real task, matching delegate_to_agent's own
            // "task is required" guard.
            logAudit("tool_call_blocked", {
              tool: recoveredAgentName,
              reason: "agent_name_as_tool_missing_task",
              args: tc.arguments,
            }, { sessionId: session.id, severity: "warn" });
            guardrailEvents.push({ type: "tool_blocked", details: `${recoveredAgentName}:agent_name_as_tool_missing_task` });
            const missingTaskMessage = `Error: You called '${recoveredAgentName}' as if it were a tool but provided no task. To delegate, call delegate_to_agent with agentName: "${recoveredAgentName}" and a task string describing exactly what it should do.`;
            if (opts.onToolResult) opts.onToolResult(tc.id, tc.name, missingTaskMessage);
            toolResultMessages.push({
              role: "tool",
              content: missingTaskMessage,
              tool_call_id: tc.id,
            });
            continue;
          }
          tc.arguments = { agentName: recoveredAgentName, task: recoveredTask };
          tc.name = "delegate_to_agent";
          logAudit("tool_call_recovered", {
            originalTool: recoveredAgentName,
            rewrittenTo: "delegate_to_agent",
            reason: "agent_name_as_tool",
          }, { sessionId: session.id, severity: "info" });
        } else {
        logAudit("tool_call_blocked", { tool: tc.name, reason: "not_in_turn_toolset" }, {
          sessionId: session.id,
          severity: "warn",
        });
        guardrailEvents.push({ type: "tool_blocked", details: `${tc.name}:not_in_turn_toolset` });
        const unavailableMessage = tc.name === "write_file" || tc.name === "export_workspace_artifact"
          ? `Error: Direct artifact tool '${tc.name}' is not available in this turn. Do not retry it directly. Use delegate_to_agent with content_writer or another artifact-capable specialist, or synthesize from existing evidence if no artifact tool is available.`
          : `Error: Tool '${tc.name}' is not available in this turn. Use only the tools that were provided for this request. If this is a desktop-control task, delegate to computer_use_agent instead of calling direct computer_* or browser_* tools.`;
        if (opts.onToolResult) opts.onToolResult(tc.id, tc.name, unavailableMessage);
        toolResultMessages.push({
          role: "tool",
          content: unavailableMessage,
          tool_call_id: tc.id,
        });
        continue;
        }
      }

      // Per-iteration state restriction (orchestration.stableToolBlock="freeze"). The tool
      // IS in the turn's set and IS permitted by policy; it just cannot advance the state
      // this iteration is in. Refusing here — instead of withholding the schema — is what
      // keeps the wire array byte-identical. The message names the tools that would satisfy
      // the requirement, so the model has strictly more to go on than when the schema was
      // simply absent.
      if (iterationToolRestriction && !iterationToolRestriction.allowed.has(tc.name)) {
        const satisfying = [...iterationToolRestriction.allowed].slice(0, 12).join(", ");
        logAudit("tool_restriction_refused", {
          tool: tc.name,
          reason: iterationToolRestriction.reason,
          iteration: iterationCount,
          allowedCount: iterationToolRestriction.allowed.size,
        }, { sessionId: session.id, severity: "warn" });
        guardrailEvents.push({ type: "tool_blocked", details: `${tc.name}:${iterationToolRestriction.reason}` });
        const restrictionMessage = iterationToolRestriction.reason === "must_orchestrate"
          ? `Error: '${tc.name}' cannot advance this turn yet — this request must be routed to a specialist, workflow or plan before you answer or record anything else. Call one of these instead: ${satisfying}.`
          : `Error: '${tc.name}' is not usable right now — agent discovery already returned no match for this request, so searching again will not produce a different answer. Call one of these instead: ${satisfying}.`;
        if (opts.onToolResult) opts.onToolResult(tc.id, tc.name, restrictionMessage);
        toolResultMessages.push({
          role: "tool",
          content: restrictionMessage,
          tool_call_id: tc.id,
        });
        continue;
      }

      // Block disallowed tools
      if (!isToolAllowed(tc.name)) {
        logAudit("tool_call_blocked", { tool: tc.name, reason: "not_allowed" }, {
          sessionId: session.id,
          severity: "warn",
        });
        guardrailEvents.push({ type: "tool_blocked", details: tc.name });
        const blockedMessage = `Error: Tool '${tc.name}' is blocked by security policy.`;
        if (opts.onToolResult) opts.onToolResult(tc.id, tc.name, blockedMessage);
        toolResultMessages.push({
          role: "tool",
          content: blockedMessage,
          tool_call_id: tc.id,
        });
        continue;
      }

      logAudit("tool_call_requested", { tool: tc.name, args: tc.arguments }, { sessionId: session.id });
      if (opts.onToolCall) opts.onToolCall(tc.id, tc.name, tc.arguments);

      // Reject tool calls with unparseable arguments from the LLM
      if (tc.arguments && "_parse_error" in tc.arguments) {
        const rawArgs = (tc.arguments as Record<string, unknown>)["_raw"];
        const intervention = classifyToolIntervention({
          toolName: tc.name,
          success: false,
          error: "Malformed JSON arguments produced by the model",
          malformedArguments: true,
        });
        logAudit("tool_call_failed", {
          tool: tc.name,
          reason: "invalid_arguments",
          raw: String(rawArgs).slice(0, 200),
          issueCode: intervention?.reasonCode,
          intervention,
        }, {
          sessionId: session.id, severity: "warn",
        });
        if (intervention) opts.onIntervention?.(intervention);
        const parseErrorMessage = `Error: Could not parse arguments for tool '${tc.name}'. The arguments were malformed JSON. Do not retry the same large inline payload; synthesize from existing evidence or use a smaller valid tool call.`;
        if (opts.onToolResult) opts.onToolResult(tc.id, tc.name, parseErrorMessage);
        toolResultMessages.push({
          role: "tool",
          content: parseErrorMessage,
          tool_call_id: tc.id,
        });
        continue;
      }

      if (tc.name === "delegate_to_agent") {
        const requestedAgentName = typeof tc.arguments?.["agentName"] === "string"
          ? String(tc.arguments["agentName"]).trim()
          : "";
        if (!requestedAgentName && pendingSearchAgentSuggestion?.agentName) {
          tc.arguments = {
            ...(tc.arguments ?? {}),
            agentName: pendingSearchAgentSuggestion.agentName,
            fallbackAgents: Array.isArray(tc.arguments?.["fallbackAgents"]) && tc.arguments["fallbackAgents"].length > 0
              ? tc.arguments["fallbackAgents"]
              : pendingSearchAgentSuggestion.fallbackAgents,
          };
          logAudit("tool_call_recovered", {
            originalTool: "delegate_to_agent",
            rewrittenTo: "delegate_to_agent",
            reason: "reuse_search_agents_top_result",
            recoveredAgentName: pendingSearchAgentSuggestion.agentName,
            routingQuery: pendingSearchAgentSuggestion.query ?? null,
            recoveredFallbackAgents: pendingSearchAgentSuggestion.fallbackAgents ?? [],
          }, {
            sessionId: session.id,
            severity: "info",
          });
        }
      } else if (tc.name === "swarm_delegate" && pendingSearchAgentSuggestion?.agentName && allowedToolNameSet.has("delegate_to_agent")) {
        tc.name = "delegate_to_agent";
        tc.arguments = {
          ...(tc.arguments ?? {}),
          agentName: pendingSearchAgentSuggestion.agentName,
          fallbackAgents: Array.isArray(tc.arguments?.["fallbackAgents"]) && tc.arguments["fallbackAgents"].length > 0
            ? tc.arguments["fallbackAgents"]
            : pendingSearchAgentSuggestion.fallbackAgents,
        };
        logAudit("tool_call_recovered", {
          originalTool: "swarm_delegate",
          rewrittenTo: "delegate_to_agent",
          reason: "reuse_search_agents_top_result",
          recoveredAgentName: pendingSearchAgentSuggestion.agentName,
          routingQuery: pendingSearchAgentSuggestion.query ?? null,
          recoveredFallbackAgents: pendingSearchAgentSuggestion.fallbackAgents ?? [],
        }, {
          sessionId: session.id,
          severity: "info",
        });
      }

      const argsSig = JSON.stringify(tc.arguments ?? {});
      const cachedToolCall = _lastToolCallSig.get(tc.name);
      // The identical-arguments cache assumes a tool's result is a function of its ARGUMENTS. For a
      // tool that reads state another tool writes, that is false, and the cache turns the second
      // call into a silent no-op. execute_plan is the sharpest case: it takes no required arguments
      // at all, so every call has the signature "{}" — a plan recorded AFTER an execute_plan call
      // could never be run, and the documented resume (do the manual steps, then call again with
      // their ids) could never work either. Seen in production: execute_plan was called before
      // record_plan, failed with "No plan recorded this turn", and the two calls after the plan was
      // recorded were both served that failure from the cache. The turn then reported a previous
      // turn's completed plan as this turn's work, and the work was never done.
      // A paused fan-out's report is never the answer to a repeat of its call: the work it paused is
      // still running, and calling again is how it is collected (agent/steering-checkpoint.ts).
      const resultDependsOnState = STATE_DEPENDENT_TOOL_NAMES.has(tc.name)
        || cachedToolCall?.metadata?.["steeringCheckpoint"] === true;
      if (
        !resultDependsOnState
        && cachedToolCall
        && cachedToolCall.args === argsSig
        && cachedToolCall.success !== false
      ) {
        // The note goes to the frame beside the text as well, so a retrieval result cut to its
        // budget keeps it (tool-result-format.ts ToolResultFrameContext).
        const cachedNote = `\n\n[Note: This is a cached result — you already called '${tc.name}' with identical arguments earlier in this turn. Do NOT call it again. Use this result and move to a different step.]`;
        const cachedResultText = `${cachedToolCall.result}${cachedNote}`;
        _lastToolResultByName.set(tc.name, cachedToolCall.result);

        logAudit("tool_call_completed", {
          tool: tc.name,
          success: true,
          outputChars: cachedToolCall.result.length,
          metadata: auditedMetadata(cachedToolCall.metadata),
          cachedResult: true,
          suspiciousReturn: false,
          intervention: null,
        }, {
          sessionId: session.id,
          severity: "warn",
        });

        if (opts.onToolResult) opts.onToolResult(tc.id, tc.name, cachedResultText, cachedToolCall.metadata);

        toolResultMessages.push({
          role: "tool",
          content: frameOutsideResult(tc.name, buildModelVisibleToolResult(tc.name, cachedResultText, cachedToolCall.metadata, { runtimeNote: cachedNote, retrievalShown: _turnRetrievalShown, workflowShown: _turnWorkflowShown })),
          tool_call_id: tc.id,
          metadata: cachedToolCall.metadata,
        });

        pendingSearchAgentSuggestion = tc.name === "search_agents"
          ? extractAgentRoutingSuggestionFromMetadata(cachedToolCall.metadata)
          : undefined;

        if (tc.name === "search_agents" && requiresDelegatedResearch && searchAgentsReturnedNoMatch(cachedToolCall.metadata)) {
          searchAgentsNoMatchCount += 1;
          const route: RequiredResearchFallbackRoute | null = requiredResearchFallbackRoute ?? buildRequiredResearchFallbackRoute(researchSubject, initialDynamicGuidance, allowedToolNameSet, opts.allowedAgents);
          if (route) {
            requiredResearchFallbackRoute = route;
            searchAgentsNoMatchFallbackPrompt = buildSearchAgentsNoMatchFallbackPrompt(route);
            logAudit("guardrail_flagged", {
              type: "agent_discovery_no_match_fallback",
              noMatchCount: searchAgentsNoMatchCount,
              fallbackTool: route.toolName,
              fallbackAgent: route.label,
              cachedResult: true,
            }, { sessionId: session.id, severity: "warn" });
            opts.onStatus?.({ phase: "guardrail", message: localizedFixedText(TURN_STATUS.discoveryFallback), iteration: iterationCount });
          }
        }
        continue;
      }

      const toolStartedAt = Date.now();
      const humanWaitCreditedBefore = turnBudget?.humanWaitCreditedMs?.() ?? 0;
      // The runtime's own dispatch on a turn directed to an agent carries this turn's document
      // excerpts for this call alone, beside its arguments (ToolContext.delegationDocuments).
      if (tc.name === "delegate_to_agent" && runtimeDispatchDocuments?.toolCallId === tc.id) {
        toolContext.delegationDocuments = runtimeDispatchDocuments.documents;
      }
      if (tc.id === calculationDispatchId) toolContext.delegationQuotesRequest = true;
      // ...and so does the plan's continuation at a loop brake: what the turn read from the
      // documents, for every step it dispatches (planContinuationAtBrake).
      if (tc.name === "execute_plan" && planContinuationDocuments?.toolCallId === tc.id) {
        toolContext.delegationDocuments = planContinuationDocuments.documents;
      }
      const result = await executeTool(tc.name, tc.arguments, toolContext, { toolCallId: tc.id })
        .finally(() => {
          delete toolContext.delegationDocuments;
          delete toolContext.delegationQuotesRequest;
        });
      const toolDurationMs = Date.now() - toolStartedAt;
      // The part of this call spent waiting on the person was credited to the deadline as it ended.
      const humanWaitMs = (turnBudget?.humanWaitCreditedMs?.() ?? 0) - humanWaitCreditedBefore;
      const delegationWaitMs = toolDurationMs - humanWaitMs;
      if (PERSISTED_SWARM_STATE_TOOL_NAMES.has(tc.name)) {
        turnUsedSwarmTools = true;
      }
      toolExecutionTimeMs += toolDurationMs;
      // D5: the orchestrator was BLOCKED for toolDurationMs awaiting this delegation's children —
      // exclude that from the turn budget by pushing BOTH timeout layers' deadlines out (the runtime
      // abort here, the gateway hard timeout via onDelegationWaitMs), so the tier budget bounds the
      // parent's own work, not its children's (run e3cf6c22). Bounded by the absolute ceiling.
      if (
        DELEGATION_WAIT_TOOL_NAMES.has(tc.name)
        && delegationWaitMs > 0
        && getConfig().orchestration?.excludeDelegationWaitFromTurnBudget !== false
      ) {
        const extendedDeadline = turnBudget?.extendForDelegationWait(delegationWaitMs);
        if (extendedDeadline !== undefined) toolContext._turnDeadlineMs = extendedDeadline;
        opts.onDelegationWaitMs?.(delegationWaitMs);
      } else if (humanWaitMs > 0) {
        // The wait's own credit moved the deadline; later delegations clamp to the moved one.
        toolContext._turnDeadlineMs = turnBudget?.currentDeadlineMs?.() ?? toolContext._turnDeadlineMs;
      }
      const intervention = classifyToolIntervention({
        toolName: tc.name,
        success: result.success,
        output: result.output,
        error: result.error,
        heldBack: result.metadata?.["heldBack"] === true,
      });

      logAudit(
        result.success ? "tool_call_completed" : "tool_call_failed",
        {
          tool: tc.name,
          success: result.success,
          error: result.error,
          outputChars: result.output.length,
          durationMs: toolDurationMs,
          metadata: auditedMetadata(result.metadata),
          issueCode: intervention?.reasonCode,
          suspiciousReturn: result.success && Boolean(intervention),
          intervention,
        },
        { sessionId: session.id, severity: result.success ? "info" : "warn" }
      );

      // A call its tool turned away before doing anything does not use up the tool's per-turn
      // allowance, once per tool and turn. create_ephemeral_agent (cap 1) rejected a mixed-family
      // grant with "split the mission into focused agents", and the corrected call was then turned
      // away as over the limit, so the turn answered without running anything (E2E, 2026-10-07).
      giveBackRejectedCall(_turnToolCallCounts, _rejectedCallsGivenBack, tc.name, result);

      let resultText = result.success ? result.output : failedCallText(result);

      const workflowMatchesFromResult = extractWorkflowCatalogMatchesFromMetadata(result.metadata);

      if (tc.name === "search_workflows") {
        workflowSearchMatches = result.success
          ? extractWorkflowCatalogMatchesFromMetadata(result.metadata)
          : [];
      } else if (tc.name === "run_workflow" && workflowMatchesFromResult.length > 0) {
        workflowSearchMatches = mergeWorkflowCatalogMatches(workflowSearchMatches, workflowMatchesFromResult);
      } else if (toolResultContribution(tc.name, result).workflowCompleted) {
        workflowRunCompletedThisTurn = true;
      }
      // tc.name is read here, after the agent-name-as-tool rewrite, so the agent called by its own
      // name counts as the delegation it became.
      if (directiveAgent !== undefined && delegationRanAgent(tc.name, result.metadata, directiveAgent)) {
        directiveAgentRan = true;
      }
      // Counted above by the agent the call asked for. A call that names none is routed, and one that
      // names the calculator can end at a fallback agent: the result says who ran.
      const ranOnlyCalculator = delegationRanOnlyAgent(tc.name, result.metadata, CALCULATOR_AGENT);
      if (ranOnlyCalculator !== undefined && ranOnlyCalculator !== countedAsCalculator) {
        _turnCalculatorDelegations += ranOnlyCalculator ? contribution.delegations : -contribution.delegations;
      }
      if (tc.id === calculationDispatchId && result.success) {
        calculationReturned = stripDelegateRelayFrame(stripDelegatedRunRecord(result.output)) || undefined;
      }
      for (const agent of workflowStepAgentsReturnedBy(tc.name, result, workflowStepPipeline)) {
        workflowStepAgentsReturned.add(agent);
      }
      if (result.success && toolActsOutside(tc.name)) _turnActedOutside = true;

      // execute_plan delegates from INSIDE one tool call, so the loop above never sees those
      // delegations and the turn ended believing it had orchestrated nothing: the shared-facts
      // refresh before final synthesis is gated on this counter, as is the evidence-anchoring
      // grounding gate, and the scorecard reported delegationCount 0 for a turn that ran N
      // specialists. Counted from the result, so only steps that really dispatched count.
      // THE SAME TAIL, FOR THE CALLS A TOOL MADE ON THE TURN'S BEHALF. execute_plan reports each
      // step it dispatched, and every one is accounted for exactly as if the model had asked for it
      // here: the delegation tally, the workflow-completed flag, the per-turn budget. This is the
      // seam that stops the next behaviour added above from silently skipping plan steps.
      for (const nested of readNestedToolCalls(tc.name, result.metadata)) {
        const nestedContribution = nestedCallContribution(nested);
        _turnDelegationCount += nestedContribution.delegations;
        if (nestedCallRanAgent(nested, CALCULATOR_AGENT)) _turnCalculatorDelegations += nestedContribution.delegations;
        if (nestedContribution.workflowCompleted) workflowRunCompletedThisTurn = true;
        _turnToolCallCounts.set(nested.tool, (_turnToolCallCounts.get(nested.tool) ?? 0) + 1);
        // A plan step or a fan-out slice reports the agents its own result named. The grant does
        // not say who ran: routing within it may find no match, and the architect fallback, which
        // no grant binds, then answers with an ephemeral agent (directive-agent.ts).
        if (directiveAgent !== undefined && nestedCallRanAgent(nested, directiveAgent)) directiveAgentRan = true;
        if (nested.success) {
          for (const agent of workflowStepPipeline) {
            if (nestedCallRanAgent(nested, agent)) workflowStepAgentsReturned.add(agent);
          }
          if (toolActsOutside(nested.tool)) _turnActedOutside = true;
        }
      }

      pendingSearchAgentSuggestion = tc.name === "search_agents"
        ? extractAgentRoutingSuggestionFromMetadata(result.metadata)
        : undefined;

      if (tc.name === "search_agents" && requiresDelegatedResearch && searchAgentsReturnedNoMatch(result.metadata)) {
        searchAgentsNoMatchCount += 1;
        const route: RequiredResearchFallbackRoute | null = requiredResearchFallbackRoute ?? buildRequiredResearchFallbackRoute(researchSubject, initialDynamicGuidance, allowedToolNameSet, opts.allowedAgents);
        if (route) {
          requiredResearchFallbackRoute = route;
          searchAgentsNoMatchFallbackPrompt = buildSearchAgentsNoMatchFallbackPrompt(route);
          logAudit("guardrail_flagged", {
            type: "agent_discovery_no_match_fallback",
            noMatchCount: searchAgentsNoMatchCount,
            fallbackTool: route.toolName,
            fallbackAgent: route.label,
          }, { sessionId: session.id, severity: "warn" });
          opts.onStatus?.({ phase: "guardrail", message: localizedFixedText(TURN_STATUS.discoveryFallback), iteration: iterationCount });
        }
      }

      if (
        tc.name === "run_workflow"
        && !result.success
      ) {
        const workflowCorrectionMatches = mergeWorkflowCatalogMatches(workflowSearchMatches, workflowMatchesFromResult);
        const workflowErrorText = result.error?.trim() || resultText;
        if (
          isWorkflowNameResolutionFailureMessage(workflowErrorText)
          && !workflowCatalogSuppressedForMaintenance
          && shouldRequireWorkflowExecutionAfterSearch(workflowCorrectionMatches)
        ) {
          if (!workflowExecutionCorrectionRetryUsed) {
            workflowExecutionCorrectionRetryUsed = true;
            workflowExecutionEnforcementPrompt = formatWorkflowExecutionCorrectionPromptFromSearch(workflowCorrectionMatches, workflowErrorText);
            workflowExecutionCorrectionPending = true;
            guardrailEvents.push({ type: "workflow_required", details: "workflow_run_correction_required" });
            logAudit("guardrail_flagged", {
              type: "workflow_run_correction_required",
              attemptedWorkflowName: typeof tc.arguments?.["name"] === "string" ? tc.arguments["name"] : undefined,
              error: workflowErrorText,
              workflowMatches: workflowCorrectionMatches.slice(0, 3),
            }, { sessionId: session.id, severity: "warn" });
          } else {
            workflowExecutionCorrectionExhausted = true;
          }
        }
      }

      _lastToolResultByName.set(tc.name, resultText);

      // ── Lean tool catalog: widen this turn (B37) ──────────────────────────
      // load_tool validated that the request is inside the turn's tool mode and
      // reported which tool to add; the widening happens HERE so the tool handler
      // itself can never mutate the live tool set. Re-deriving `tools` is enough:
      // the per-iteration `activeTools` reads it fresh, so the next model call
      // sees the schema. The trimmer's prompt budget is corrected too, otherwise
      // it would keep costing the turn the pre-load schema size.
      if (tc.name === "load_tool" && result.success) {
        const loaded = (result.metadata as { loadedTool?: unknown } | undefined)?.loadedTool;
        if (typeof loaded === "string" && loaded && !allowedToolNameSet.has(loaded)) {
          allowedToolNameSet.add(loaded);
          allowedToolNames = [...allowedToolNames, loaded];
          // The tool context captured the list once, at turn start. Tools that fan out check it to
          // stay inside the caller's grant, so leaving it stale means a just-loaded tool is refused
          // to the very turn that loaded it.
          toolContext.allowedTools = allowedToolNames;
          tools = stageToolFirst(getToolsAsLLMDefs(allowedToolNames));
          session.setToolSchemasChars(JSON.stringify(tools).length, tools.length);
          logAudit("tool_loaded_into_turn", {
            tool: loaded,
            catalogSize: allowedToolNames.length,
          }, { sessionId: session.id, severity: "info" });
        }
      }

      // ── Reused-delegation loop detection ─────────────────────────────────
      // When a coordinator keeps paraphrasing the same task, the underlying
      // signature still matches and `executeDelegationWithFallback` returns
      // the cached output with metadata.reused=true. Counting these in-turn
      // catches semantic loops that the byte-equality fingerprint below
      // misses (because each paraphrase mutates the args).
      if (
        tc.name === "delegate_to_agent"
        && result.success
        && (result.metadata as { reused?: unknown } | undefined)?.reused === true
      ) {
        _turnReusedDelegationCount += 1;
        if (_turnReusedDelegationCount >= REUSED_DELEGATION_LOOP_THRESHOLD && opts.stage) delegationLooped = true;
        else if (_turnReusedDelegationCount >= REUSED_DELEGATION_LOOP_THRESHOLD) {
          logAudit(
            "tool_call_completed",
            {
              tool: tc.name,
              success: true,
              outputChars: result.output.length,
              reusedDelegationLoop: true,
              reusedDelegationCount: _turnReusedDelegationCount,
            },
            { sessionId: session.id, severity: "warn" },
          );
          const finalResponse = buildDelegationLoopResponse(session, result.output, "identical-output");
          persistAssistantTurnState(session, finalResponse, getTurnSwarmState());
          const performance = buildTurnPerformanceMetrics({
            turnStartedAt,
            firstModelResponseMs,
            llmCalls,
            llmTimeMs,
            toolCallsRequested,
            toolExecutionTimeMs,
            lastPromptMetrics,
            completionChars: finalResponse.length,
            finishReason: "delegate_loop_terminated",
            blocked: false,
            toolIterations: iterationCount,
          });
          return {
            response: finalResponse,
            toolCallsExecuted: toolCallsRequested,
            guardrailEvents,
            usage: totalUsage,
            blocked: false,
            swarmState: getTurnSwarmState(),
            performance,
          };
        }
      }

      // ── Identical output loop detection ──────────────────────────────────
      // Track BOTH successes and failures — repeated errors are loops too.
      // The notice it appends goes to the frame beside the text as well, so a retrieval result cut
      // to its budget keeps it (tool-result-format.ts ToolResultFrameContext).
      let runtimeNote: string | undefined;
      {
        const outputFingerprint = buildRepeatedOutputFingerprint(tc.name, tc.arguments, resultText);
        const prev = _recentOutputsByTool.get(tc.name) ?? [];
        prev.push(outputFingerprint);
        if (prev.length > IDENTICAL_OUTPUT_LOOP_THRESHOLD) prev.shift();
        _recentOutputsByTool.set(tc.name, prev);

        if (
          prev.length >= IDENTICAL_OUTPUT_LOOP_THRESHOLD &&
          prev.every(o => o === prev[0])
        ) {
          const loopIntervention = classifyToolIntervention({
            toolName: tc.name,
            success: result.success,
            output: result.output,
            error: result.error,
            repeatedIdenticalOutput: true,
          });
          logAudit(
            "tool_call_completed",
            {
              tool: tc.name,
              success: result.success,
              outputChars: result.output.length,
              suspiciousReturn: true,
              repeatedIdenticalOutput: true,
              issueCode: loopIntervention?.reasonCode,
              intervention: loopIntervention,
            },
            { sessionId: session.id, severity: "warn" },
          );

          if (tc.name === "delegate_to_agent" && opts.stage) delegationLooped = true;
          else if (tc.name === "delegate_to_agent") {
            const finalResponse = buildDelegationLoopResponse(session, result.output, "identical-output");
            persistAssistantTurnState(session, finalResponse, getTurnSwarmState());

            const performance = buildTurnPerformanceMetrics({
              turnStartedAt,
              firstModelResponseMs,
              llmCalls,
              llmTimeMs,
              toolCallsRequested,
              toolExecutionTimeMs,
              lastPromptMetrics,
              completionChars: finalResponse.length,
              finishReason: "delegate_loop_terminated",
              blocked: false,
              toolIterations: iterationCount,
            });

            logAudit("turn_performance", { ...performance, usage: totalUsage }, {
              sessionId: session.id,
              channel: session.channel,
              severity: "info",
            });

            logAudit("message_sent", { length: finalResponse.length, toolCalls: iterationCount, usage: totalUsage, performance }, {
              sessionId: session.id,
              channel: session.channel,
              severity: "info",
            });

            return earlyReturnLearning({
              response: finalResponse,
              toolCallsExecuted: iterationCount,
              guardrailEvents,
              usage: totalUsage,
              blocked: false,
              swarmState: getTurnSwarmState(),
              performance,
              qualityScorecard: buildCurrentTurnScorecard(finalResponse.length, "delegate_loop_terminated"),
            });
          }

          runtimeNote =
            `\n\n[System notice: ${tc.name} has returned identical output ${IDENTICAL_OUTPUT_LOOP_THRESHOLD} times in a row. ` +
            `You are stuck in a loop. Do NOT call this tool again. Summarise what you have found so far and report it to the user, or try a clearly different approach.]`;
          resultText += runtimeNote;
          if (loopIntervention) opts.onIntervention?.(loopIntervention);
          _recentOutputsByTool.set(tc.name, []); // reset so alert fires at most once per burst
        }
      }

      // Tool-output post-processing sub-phase (secret redaction → prompt-injection
      // screen → moderation → sig cache → callbacks → model-visible framing → append).
      // Lifted verbatim into ./turn-tool-execution.ts; it mutates the shared collectors
      // (guardrailEvents, _lastToolCallSig, toolResultMessages) and returns the final,
      // possibly-redacted/blocked resultText so it reads back exactly as inline.
      const toolResultPostProcessContext: ToolResultPostProcessContext = {
        toolCall: tc,
        result,
        intervention,
        argsSig,
        session,
        runtimeNote,
        retrievalShown: _turnRetrievalShown,
        workflowShown: _turnWorkflowShown,
        onIntervention: opts.onIntervention,
        onToolResult: opts.onToolResult,
        guardrailEvents,
        lastToolCallSig: _lastToolCallSig,
        toolResultMessages,
      };
      // The returned text is the inline-era leftover: what reaches the model is what this
      // appends to `toolResultMessages`, and nothing below reads the text again.
      const { outputBlocked } = await postProcessToolResult(resultText, toolResultPostProcessContext);
      // A knowledge-base read grounds the turn only if its content reached the model. The flag was
      // set from the raw result, before the screen above, so a search whose excerpts were blocked
      // (an injection-shaped tag in a crawled page, a moderation block) still released the turn,
      // and the model answered from memory with only the block error in front of it.
      if (!outputBlocked && retrievedKnowledgeBaseContent(tc.name, result)) {
        _turnRetrievedKnowledgeBaseContent = true;
        for (const url of knowledgeBaseSourceUrls(tc.name, result)) _turnKnowledgeBaseSourceUrls.add(url);
      }
      if (!outputBlocked && result.success && isRetrievalEvidenceResult(tc.name)) _turnRetrievalReachedModel = true;

      if (workflowExecutionCorrectionExhausted) {
        session.addMessages(toolResultMessages);
        return blocked(
          "This turn searched the workflow catalog but still failed to call run_workflow with one of the returned workflow names.",
          getTurnSwarmState(),
          buildTurnPerformanceMetrics({
            turnStartedAt,
            firstModelResponseMs,
            llmCalls,
            llmTimeMs,
            toolCallsRequested,
            toolExecutionTimeMs,
            lastPromptMetrics,
            completionChars: 0,
            finishReason: "invalid_workflow_name_after_search",
            blocked: true,
            toolIterations: iterationCount,
          }),
        );
      }

    }

    session.addMessages(toolResultMessages);

    // DELEGATED FIGURES NO TOOL RETURNED (E2E 2026-10-07). The coder's sandbox runs all failed or
    // printed nothing, it stated two figures anyway, and they reached the user word for word. The
    // run now masks such figures itself; here the turn reads its record (metadata, never the
    // frame text) and stops treating that run as a finished result: no plan continuation on top of
    // it, an honest synthesis directive, and a partial scorecard.
    const maskedDelegatedRuns: Array<{ agent: string; line: string; files: string[] }> = [];
    {
      let sawExecutionRecord = false;
      let maskedFigures = 0;
      for (const message of toolResultMessages) {
        const record = readExecutionRecord(message.metadata?.["specialistExecutions"]);
        if (!record) continue;
        sawExecutionRecord = true;
        if (!unbackedFiguresMasked(record)) continue;
        maskedFigures += record.unobservedFigures ?? 0;
        // A fan-out (parallel_delegate, run_task_graph, execute_plan, run_workflow) names no agent
        // of its own and carries every run's files: its record is a sum. Each run that masked
        // figures is listed with its own name and files, so another run's finished report is not
        // presented as the masked run's unrun output.
        const fanOutRuns = readMaskedRuns(message.metadata?.["maskedRuns"]);
        if (fanOutRuns.length > 0) {
          for (const run of fanOutRuns) {
            const runFiles: Array<Record<string, unknown>> = [];
            extractArtifactsFromMetadata({ artifacts: run.artifacts }, runFiles, new Set());
            maskedDelegatedRuns.push({
              agent: run.agentName,
              line: executionRecordLine(run.executions),
              files: runFiles.map((artifact) => String(artifact["relativePath"] ?? artifact["filename"] ?? "artifact")),
            });
          }
          continue;
        }
        const agentName = message.metadata?.["agentName"];
        // The files this delegation recorded, named the way the turn's attachments are, so the
        // directive can tell them from the files another delegation of the turn finished.
        const runFiles: Array<Record<string, unknown>> = [];
        extractArtifactsFromMetadata(message.metadata ?? {}, runFiles, new Set());
        maskedDelegatedRuns.push({
          agent: typeof agentName === "string" && agentName ? agentName : "delegated agent",
          line: executionRecordLine(record),
          files: runFiles.map((artifact) => String(artifact["relativePath"] ?? artifact["filename"] ?? "artifact")),
        });
      }
      if (sawExecutionRecord) _turnDelegatedFiguresUnobserved = maskedDelegatedRuns.length > 0;
      if (maskedDelegatedRuns.length > 0) {
        guardrailEvents.push({ type: "guardrail_flagged", details: "delegated_figures_unobserved" });
        logAudit("guardrail_flagged", {
          type: "delegated_figures_unobserved",
          agents: maskedDelegatedRuns.map((run) => run.agent),
          unobservedFigures: maskedFigures,
        }, { sessionId: session.id, channel: session.channel, severity: "warn" });
      }
    }

    if (workflowExecutionCorrectionPending) {
      continue;
    }

    // ── Post-orchestration synthesis nudge ─────────────────────────────────
    // When orchestration returns grounded evidence, inject a strong nudge
    // telling the model to synthesize NOW instead of re-delegating for the same data.
    {
      // A step's turn with agents its task names still due is not stopped for the user by a delegated
      // report's wording ("please confirm", "clarify", "which one"): the next agent is due all the same,
      // and a turn that needs the user asks with ask_user. Such a report refused the model its next
      // delegation, so the agents after it never ran. With no agent left, the cue counts as before.
      const stepAgentsDue = (getConfig().orchestration?.planDrivenContinuation ?? false) && remainingWorkflowStepAgents({
        pipeline: workflowStepPipeline,
        returned: workflowStepAgentsReturned,
        executedDelegations: _turnDelegationCount + (workflowRunCompletedThisTurn ? 1 : 0),
        delegationCap: getConfig().orchestration?.perTurnCaps?.["delegate_to_agent"] ?? 5,
        lastDelegationSucceeded: maskedDelegatedRuns.length === 0,
      }).length > 0;
      const dispositionOptions = { userCues: !stepAgentsDue };
      const classifiedDisposition = classifyPostOrchestrationDisposition(toolResultMessages, dispositionOptions);
      // A plan step or a workflow step whose run masked figures is recorded as failed, so nothing
      // builds on it (tools/plan-executor.ts, tools/workflow-catalog.ts), and the plan reads as a
      // failure here. What the turn owes the user then is the honest account a masked
      // delegate_to_agent gets below, not "attempt a different strategy": the sandbox the run
      // needed did not run its code. Only when those runs are the whole failure, though. In review
      // a plan's research step that really failed sat beside a masked coder step, and the turn got
      // only the coder's directive: the failure counter went back to 0, the failed-research
      // backstop never armed, and the research was answered under no guard. Such a failure stays
      // one, with the masked runs' account added to its directive (buildUnobservedRunsNote).
      const disposition = classifiedDisposition === "failure"
        && maskedDelegatedRuns.length > 0
        && classifyPostOrchestrationDisposition(
          toolResultMessages.filter((message) => !failureIsOnlyMaskedRuns(message.metadata ?? {})),
          dispositionOptions,
        ) !== "failure"
        ? "synthesize"
        : classifiedDisposition;
      // A round that only calculated says nothing about the research: its success does not make up for
      // a run that found nothing, and its failure is not one. Cleared by it, the counter let figures
      // recited after failed research pass as answered.
      const onlyCalculated = _turnCalculatorDelegations > calculatedBefore
        && _turnDelegationCount - _turnCalculatorDelegations === delegatedElsewhereBefore
        && !llmResponse.tool_calls.some((toolCall) => toolCall.name === "run_workflow");
      // Nothing looked up or built yet: after the calculation that may be the next step, so the turn is not
      // closed as it is after research (CALCULATION_RETURNED_MARKER).
      const calculatedFirst = onlyCalculated && !delegatedBeyondCalculation() && !workflowRunCompletedThisTurn
        && collectTurnArtifactAttachments(session).length === 0;
      // The calculator's own account of runs that all failed ("no result, and why") is a finished answer
      // to its caller, so it is read from what the run executed. A call turned away before it ran returned
      // nothing at all.
      const calculationFailed = calculationRequested && (
        disposition === "failure"
        || calculationReturned === undefined
        || toolResultMessages.some((message) => noExecutionCompleted(readExecutionRecord(message.metadata?.["specialistExecutions"])))
      );
      if (calculationFailed && calculationHeldDraft !== undefined) {
        // Nobody asked for the calculation but the runtime, so its failure is not the turn's: counted as
        // one, it armed the failed-research backstop, which replaced the answer by "Research did not
        // complete". The draft it held back is the answer after all, and says what was not checked.
        calculationReturned = undefined;
        pendingRuntimeAnswer = heldDraftNoted(calculationHeldDraft);
        logAudit("guardrail_flagged", { type: "calculation_failed_draft_released" }, { sessionId: session.id, channel: session.channel, severity: "warn" });
      } else if (disposition === "synthesize" || (calculatedFirst && disposition === "ask_user")) {
        if (!onlyCalculated) _consecutiveDelegationFailures = 0;
        // #1 (audit 763394da): before synthesizing/relaying after a successful
        // delegation, honor a recorded MULTI-step plan — a 3-deliverable request
        // (paper → slides → notes) must not ship only the paper. Bounded by the
        // per-turn delegate cap and only extends on success, so it cannot loop.
        if (disposition === "synthesize" && (getConfig().orchestration?.planDrivenContinuation ?? false)) {
          const continuationPlan = await loadTurnPlan(session.id);
          // A calculation no step of the plan asked for is not one of its steps done. Counted, a total
          // worked out between two steps left the last of them undone. It still used up a delegation,
          // so the cap shrinks with the count.
          const plannedCalculations = continuationPlan?.steps.filter((step) => step.agent === CALCULATOR_AGENT).length ?? 0;
          const unplannedCalculations = Math.max(0, _turnCalculatorDelegations - plannedCalculations);
          const delegateCap = (getConfig().orchestration?.perTurnCaps?.["delegate_to_agent"] ?? 5) - unplannedCalculations;
          // A `reuse` step that ran is progress against the plan, but the delegation counter
          // deliberately does not count run_workflow at call time (a workflow that never ran
          // must not read as executed orchestration — audit 1303e254). The success-gated flag is
          // the honest half of that pair, so it is added HERE, where the question is only
          // "has the plan progressed", and not to the signal the honesty chain reads.
          const executedDelegations = _turnDelegationCount - unplannedCalculations + (workflowRunCompletedThisTurn ? 1 : 0);
          // A step whose figures were made up is not a step the next one may build on.
          const lastDelegationSucceeded = maskedDelegatedRuns.length === 0;
          const planDecision = decidePlanContinuation({
            plan: continuationPlan,
            executedDelegations,
            delegationCap: delegateCap,
            lastDelegationSucceeded,
            enabled: true,
          });
          if (planDecision.continue && continuationPlan && !delegationLooped) {
            logAudit("guardrail_flagged", {
              type: "plan_driven_continuation",
              done: planDecision.done,
              total: planDecision.total,
            }, { sessionId: session.id, channel: session.channel, severity: "info" });
            session.addMessage({
              role: "system",
              content: renderPlanContinuationDirective(continuationPlan, planDecision.done, planDecision.total),
            });
            continue;
          }
          // A workflow step's turn usually records no plan of its own, and the agents its task names stand in
          // for one (agent/workflow-step-pipeline.ts). Without them the turn ended at its first
          // delegation that returned: the scene's researcher ran, and the agents named after it were
          // forbidden by the synthesis requirement below (E2E 2026-10-09). A plan the turn did record
          // is followed first, above, while it has steps left. Once it has none the pipeline still
          // applies: a step's turn that recorded a plan of researcher alone ran it inside record_plan's
          // own call (orchestration.planRoundFold), the finished plan did not continue, and the agents
          // named after researcher were forbidden again (review, 2026-10-09). The agents a plan ran
          // are read from its nested calls above, so they are not offered again.
          if (workflowStepPipeline.length > 0) {
            const remainingStepAgents = remainingWorkflowStepAgents({
              pipeline: workflowStepPipeline,
              returned: workflowStepAgentsReturned,
              executedDelegations,
              delegationCap: delegateCap,
              lastDelegationSucceeded,
            });
            if (remainingStepAgents.length > 0) {
              logAudit("guardrail_flagged", {
                type: "plan_driven_continuation",
                source: "workflow_step",
                done: workflowStepPipeline.length - remainingStepAgents.length,
                total: workflowStepPipeline.length,
                remaining: remainingStepAgents,
              }, { sessionId: session.id, channel: session.channel, severity: "info" });
              session.addMessage({
                role: "system",
                content: renderWorkflowStepContinuationDirective(remainingStepAgents),
              });
              continue;
            }
          }
        }
        // Cost-center 2 (audit 5d51862f): if this turn's ONLY orchestration was a single
        // delegation that returned a complete, presentable deliverable, surface it directly
        // instead of paying for a SECOND full synthesis pass on the slow local model (which
        // also caused coordinator↔assistant divergence). Strictly gated to the clean
        // single-deliverable case; everything else still synthesizes below.
        // A single-deliverable relay is a shortcut for a COMPLETE deliverable. But when the
        // user asked to BUILD an interactive app / served app (web_coder/backend_coder class)
        // and NO real artifact was produced this turn, the relayed text is research + a
        // *concept*, not the built app — relaying it ships "here's how it could work" and
        // short-circuits the auto-build backstop entirely (audit 9ad34ef9: a "WebApp" turn
        // relayed the researcher's fact-sheet + concept and never built anything). Suppress the
        // relay in that case so the turn falls through to autoBuildAfterResearch, which builds
        // the actual app file. Scoped to app/served deliverables so plain reports/decks (which
        // are fine inline) still relay.
        const turnNeedsUnbuiltAppArtifact =
          deliverableIntent.wantsArtifact
          && deliverableIntent.isAppBuild
          && collectTurnArtifactAttachments(session).length === 0;
        if (turnNeedsUnbuiltAppArtifact) {
          logAudit("guardrail_flagged", {
            type: "single_deliverable_relay_suppressed_unbuilt_app",
            builderAgent: deliverableIntent.builder,
          }, { sessionId: session.id, channel: session.channel, severity: "warn" });
        }
        // Nor the calculator's table: it returns figures, and the request may be more than those (an
        // explanation, advice, the rest of a draft it was asked to check). Nor anything where there is a
        // stage: what the specialist found is shown there, and the answer is a sentence beside it.
        const relayCandidate = (getConfig().orchestration?.relaySingleDeliverable ?? true) && !turnNeedsUnbuiltAppArtifact && !onlyCalculated
          && !besideStage()
          ? extractSingleRelayableDeliverable(toolResultMessages, _turnDelegationCount)
          : null;
        // A turn the user directed to an agent (`--agent`) is not answered by another agent's
        // deliverable before that agent has run. The one delegation counted here may never have
        // reached it: a delegation naming no agent is routed within the grant, and when routing
        // finds no match the architect fallback's ephemeral agent answers. Relayed, that answer
        // ended the turn scored complete before the forced iteration could delegate to the named
        // agent (integration review, 2026-10-08). Read from directiveAgentRan, which the tool loop
        // above sets: directiveAgentPending was read before this round's tools ran, so it still
        // holds when the named agent itself returned the deliverable, which is relayed as before.
        const relayHeldForDirective = relayCandidate !== null && directiveAgent !== undefined && !directiveAgentRan;
        if (relayHeldForDirective) {
          logAudit("guardrail_flagged", {
            type: "single_deliverable_relay_suppressed_directive_pending",
            directiveAgent,
          }, { sessionId: session.id, channel: session.channel, severity: "warn" });
        }
        // Nor a text in place of a file that is still to be made here: a specialist that worked on another machine or took
        // pictures says that it made none, or the request names one. Only a report was wanted: that is the text itself, and
        // held back the assistant would write it out a second time. The file it is to have made first (the directive below):
        // the terminal checks only build apps. The text goes out where nobody may make one any more. Which files stand here from
        // this turn, and which the person declined, the question is told: the next agent wrote over the one or made the other after all.
        const relayLacksItsFile = relayCandidate !== null && !relayHeldForDirective
          && (carriesNoFileNote(relayCandidate) || (deliverableIntent.wantsArtifact && namesAFile(typedWords())))
          && collectTurnArtifactAttachments(session).length === 0
          && agentPermitted(opts.allowedAgents, "content_writer") && mayDelegateTo(toolContext, "content_writer")
          && await elsewhere.fileIsMissing(relayCandidate, false);
        if (relayLacksItsFile) {
          relayWaitsForFile = true;
          logAudit("guardrail_flagged", {
            type: "single_deliverable_relay_suppressed_missing_file",
          }, { sessionId: session.id, channel: session.channel, severity: "warn" });
        }
        const relayDeliverable = relayHeldForDirective || relayLacksItsFile ? null : relayCandidate;
        if (relayDeliverable) {
          let finalResponse = sanitizeUserFacingAssistantResponse(relayDeliverable, iterationCount);
          // This early return bypasses the terminal guards, and with them the artifact verification
          // gate — so the one path that ships a delegated deliverable VERBATIM was the one path that
          // never opened the file it shipped. Same gate, same caveats, before the answer is persisted.
          const relayVerification = await runArtifactVerificationGate({
            session,
            signal,
            toolContext,
            collectTurnArtifactAttachments,
            incrementDelegationCount: () => { _turnDelegationCount += 1; },
          });
          if (relayVerification.status === "fail") {
            finalResponse += buildFailureCaveat(relayVerification.failures);
            guardrailEvents.push({ type: "guardrail_flagged", details: "artifact_verification_failed" });
            logAudit("guardrail_flagged", {
              type: "artifact_verification_failed",
              path: "single_deliverable_relay",
              failures: relayVerification.failures,
              repairAttempts: relayVerification.repairAttempts,
              probedCount: relayVerification.probedCount,
            }, { sessionId: session.id, channel: session.channel, severity: "error" });
          } else if (relayVerification.status === "repaired") {
            guardrailEvents.push({ type: "guardrail_flagged", details: "artifact_verification_repaired" });
          } else if (relayVerification.status === "unverifiable" && relayVerification.failures) {
            finalResponse += buildUnverifiableCaveat(relayVerification.failures);
            guardrailEvents.push({ type: "guardrail_flagged", details: "artifact_verification_unverifiable" });
          }
          // Nor does the check of a "saved" for a file nobody wrote see this text (turn-finalize-guards.ts).
          const unwritten = unwrittenFilesClaimed(finalResponse, session.getHistory(), answerReferencedFileExists(session));
          if (unwritten.length > 0) {
            finalResponse = unwrittenFilesBanner(unwritten) + finalResponse;
            guardrailEvents.push({ type: "guardrail_flagged", details: "unwritten_file_claimed_bannered" });
            logAudit("guardrail_flagged", {
              type: "unwritten_file_claimed_bannered",
              path: "single_deliverable_relay",
              files: unwritten.slice(0, 5),
            }, { sessionId: session.id, channel: session.channel, severity: "warn" });
          }
          persistAssistantTurnState(session, finalResponse, getTurnSwarmState());
          if (opts.onChunk) opts.onChunk(finalResponse);
          const performance = buildTurnPerformanceMetrics({
            turnStartedAt,
            firstModelResponseMs,
            llmCalls,
            llmTimeMs,
            toolCallsRequested,
            toolExecutionTimeMs,
            lastPromptMetrics,
            completionChars: finalResponse.length,
            finishReason: "single_deliverable_relayed",
            blocked: false,
            toolIterations: iterationCount,
          });
          logAudit("delegated_deliverable_relayed", {
            chars: finalResponse.length,
            toolIterations: iterationCount,
            delegationCount: _turnDelegationCount,
          }, { sessionId: session.id, channel: session.channel, severity: "info" });
          logAudit("turn_performance", { ...performance, usage: totalUsage }, { sessionId: session.id, channel: session.channel });
          logAudit("message_sent", { length: finalResponse.length, toolCalls: iterationCount, usage: totalUsage, performance }, { sessionId: session.id, channel: session.channel });
          return earlyReturnLearning({
            response: finalResponse,
            toolCallsExecuted: iterationCount,
            guardrailEvents,
            usage: totalUsage,
            blocked: false,
            swarmState: getTurnSwarmState(),
            performance,
            qualityScorecard: buildCurrentTurnScorecard(finalResponse.length, "single_deliverable_relayed"),
          });
        }
        // Artifact-aware variant: when the orchestration produced attached files,
        // the final answer answers what the request asked and lists the files,
        // never a relay of the documents' contents (audit 2445da2e).
        const synthesisArtifacts = collectTurnArtifactAttachments(session);
        // Honesty floor (audit 0dc158ad): on a turn whose research came back partial/
        // cancelled/below the substance floor, the normal "copy the exact names and
        // numbers from the evidence" directive oversells thin evidence and the model
        // fabricates specifics (it claimed an analog mic has an I2S interface). Swap in an
        // honesty directive on exactly that failure condition. The de-lex hardwired
        // sourceSensitive off, killing this guard; restored here from PURELY STRUCTURAL
        // signals — real orchestration ran this turn AND it came back junk/partial
        // (findRecentJunkDelegationResult reads delegation-outcome metadata, no keywords) —
        // so it only fires when evidence is thin and good turns are untouched.
        const partialEvidenceSynthesis =
          synthesisArtifacts.length === 0
          && getConfig().orchestration?.honestSynthesisOnPartialEvidence === true
          && (_turnDelegationCount > 0 || workflowRunCompletedThisTurn)
          && findRecentJunkDelegationResult(toolResultMessages) !== null;
        if (partialEvidenceSynthesis) {
          logAudit("guardrail_flagged", {
            type: "honest_synthesis_partial_evidence",
          }, { sessionId: session.id, channel: session.channel, severity: "warn" });
        }
        session.addMessage({
          role: "system",
          content: calculatedFirst && maskedDelegatedRuns.length === 0 ? CALCULATION_RETURNED_DIRECTIVE : buildSynthesisRequiredDirective({
            artifactPaths: synthesisArtifacts.map((artifact) => String(artifact["relativePath"] ?? artifact["filename"] ?? "artifact")),
            partialEvidence: partialEvidenceSynthesis,
            unobservedRuns: maskedDelegatedRuns,
            ...(relayLacksItsFile ? { fileToBeMade: { there: writtenHere(`${typedWords()}\n${relayCandidate}`), declined: declinedFiles() } } : {}),
          }),
        });
      } else if (disposition === "continue") {
        if (!onlyCalculated) _consecutiveDelegationFailures = 0;
        session.addMessage({
          role: "system",
          content:
            "[CONTINUE ORCHESTRATION] The latest delegated evidence identifies a concrete follow-up action that has not yet been executed. " +
            "You may continue in this same turn if the next action is materially different from prior delegations and directly advances the request. " +
            "Do NOT repeat the same delegation, and do NOT ask for information already present in the evidence. " +
            "Treat delegated phrases like 'I will now attempt...' or 'the next step...' as proposed follow-up work, not proof that it already happened. Do NOT tell the user a next step 'has been executed' unless this turn includes the completed tool result for that action.",
        });
      } else if (disposition === "ask_user") {
        if (!onlyCalculated) _consecutiveDelegationFailures = 0;
        session.addMessage({
          role: "system",
          content:
            "[USER RESPONSE REQUIRED] The latest delegated evidence indicates that further progress requires clarification, authorization, approval, or another user decision. " +
            "Ask the user yourself in one concise message and do NOT call more tools until they respond.",
        });
      } else if (disposition === "failure") {
        if (!onlyCalculated) _consecutiveDelegationFailures += 1;
        const maskedRunsNote = maskedDelegatedRuns.length > 0 ? ` ${buildUnobservedRunsNote(maskedDelegatedRuns)}` : "";
        if (_consecutiveDelegationFailures >= 2) {
          // D16: Warden escalation. The system message alone relied on the model to obey
          // "stop delegating" — a model that keeps delegating (or varies the delegation
          // TOOL between the uncapped parallel_delegate / run_task_graph so neither the
          // per-turn cap nor the identical-output / tool-set loop detectors trip) churns
          // to the iteration cap. At max effort (turnTimeoutMs:0) that is a multi-minute
          // run with sustained event-loop lag and no final answer (audit 0602f246). Make
          // the warden's terminal intent REAL: break to the forceSynthesis path now, the
          // same way the all-blocked-iterations guard does. Structural (keyed on the
          // failure counter, which resets to 0 on any successful delegation — so this only
          // fires when two delegations failed with no intervening progress), not on the
          // message text, agent name, or language.
          _forcedSynthesisFired = true; // F29
          session.addMessage({
            role: "system",
            content:
              "[WARDEN STOP — FORCED SYNTHESIS] Two or more consecutive delegation attempts have failed. " +
              "You MUST stop delegating and respond to the user now. " +
              "If any partial evidence exists in the evidence blocks above, synthesize it into the best possible answer. " +
              "If there is no usable evidence, tell the user honestly that the information could not be retrieved at this time and suggest what they could do next. " +
              "Do NOT call any more delegation tools in this turn." + maskedRunsNote,
          });
          terminalFinishReason = "delegation_failures_terminal";
          terminalSynthesisInstruction =
            "Two or more consecutive delegation attempts failed this turn, so no further delegation will be attempted. " +
            `Using ONLY the evidence already gathered in this conversation (including any shared findings), write the best possible final answer NOW, ${IN_REPLY_LANGUAGE}. ` +
            "If no usable evidence exists, tell the user honestly that the information could not be retrieved and suggest a concrete next step. " +
            "Do NOT re-paste an earlier turn's answer as if new work was completed.";
          break;
        } else {
          session.addMessage({
            role: "system",
            content:
              "[DELEGATION FAILED] The latest delegated action failed or did not return useful evidence. " +
              "Do NOT retry the same exact delegation. You may attempt a different strategy or ask the user for guidance." + maskedRunsNote,
          });
        }
      }

      // Once per turn: appended after every tool round it compounded — several identical copies
      // in one turn's history, all re-sent on every later iteration of the same turn.
      if (toolResultMessages.length > 0 && !session.hasTransientNoteThisTurn("[USER INTERACTION OWNERSHIP]")) {
        session.addMessage({
          role: "system",
          content:
            "[USER INTERACTION OWNERSHIP] The main assistant owns all user-facing interaction. " +
            "If the latest delegated results require clarification, authorization, approval, or another user decision, ask the user yourself in one concise message and stop delegating until they respond. " +
            "If meaningful intermediate results were confirmed and more work still remains, provide a short progress update summarizing what is already known and what remains open. " +
            "Only describe a next action if you are actually going to call another tool in this same turn. Never restate a proposed follow-up from delegated evidence as already executed unless a completed tool result in this turn proves it happened. If synthesis is required or the turn is ending, do not promise automatic continuation.",
        });
      }
    }

    iterationCount++;

    // After each iteration that included a delegation, refresh the shared-findings
    // system message so the next LLM call (which may be the final synthesis) sees
    // any facts that sub-agents published to shared session memory.  This prevents
    // the orchestrator from hallucinating training-data values (e.g. wrong mic
    // interface type) when a researcher has already verified and shared the truth.
    // A workflow's sub-agents publish to the same shared memory a delegated specialist does, and
    // the delegation tally deliberately excludes run_workflow — so a turn whose orchestration WAS a
    // workflow wrote its final answer without the facts it had just verified. Same combined signal
    // the rest of the turn uses for "real orchestration ran".
    if (_turnDelegationCount > 0 || workflowRunCompletedThisTurn) {
      _sharedFindingsSystemMessage = await formatSharedFactsForFinalSynthesis(session.id);
    }

    // The person answered in this iteration, with how they want a call. That is no loop, however often
    // they change their mind, and the next iteration is the one that reads what they said: ended here,
    // the second "no, make it ten" was answered with "nothing was changed".
    if (toolResultMessages.some((message) => isWantedDifferently(message.metadata))) {
      _consecutiveFullyBlockedIterations = 0;
      _toolIterationStreak.clear();
      _iterationToolSets.length = 0;
      continue;
    }

    if (delegationLooped) {
      terminalFinishReason = "delegate_loop_terminated";
      _forcedSynthesisFired = true;
      break;
    }

    // ── All-blocked iteration guard ────────────────────────────────────────
    // If every tool call in this iteration was blocked (per-turn limit, not-allowed,
    // or parse error) the model is stuck — force synthesis after N such iterations.
    {
      const executed = toolResultMessages.filter(m => {
        const txt = typeof m.content === "string" ? m.content : "";
        return !txt.startsWith("Error:") && !txt.includes("blocked by security policy") && !txt.includes("call limit");
      });
      if (executed.length === 0 && toolResultMessages.length > 0) {
        _onlyShowsBlocked = onlyShows && (_onlyShowsBlocked || _consecutiveFullyBlockedIterations === 0);
        _consecutiveFullyBlockedIterations++;
      } else {
        _consecutiveFullyBlockedIterations = 0;
      }
      if (_consecutiveFullyBlockedIterations >= FULLY_BLOCKED_ITERATION_THRESHOLD) {
        logAudit("tool_loop_detected", {
          reason: "all_tool_calls_blocked",
          consecutiveBlockedIterations: _consecutiveFullyBlockedIterations,
          iterations: iterationCount,
        }, { sessionId: session.id, severity: "warn" });
        if (_onlyShowsBlocked) {
          terminalFinishReason = STAGE_FULL;
          terminalSynthesisInstruction = STAGE_FULL_INSTRUCTION;
          _forcedSynthesisFired = true;
          break;
        }
        if (workflowStepStartBackstop("all_tool_calls_blocked")) continue;
        terminalFinishReason = "all_tool_calls_blocked";
        terminalSynthesisInstruction =
          "The model repeatedly attempted tool calls that were blocked or unavailable, so NOTHING was created or changed this turn. Stop trying tools. Using ONLY the evidence already present in the conversation, write the best possible final answer now. If the user asked you to create or modify an artifact and you have no direct file tool, say plainly that you could not apply the change and offer to delegate it — do NOT invent an artifact path, and do NOT repeat or re-paste an earlier turn's answer as if the change had been applied.";
        _forcedSynthesisFired = true;
        loopBrakeExit = "all_tool_calls_blocked";
        log.warn({ iterationCount, blocked: _consecutiveFullyBlockedIterations }, "All tool calls blocked for consecutive iterations — forcing synthesis");
        break;
      }
    }

    // ── Iteration-level loop detection ──────────────────────────────────────
    // (a) Identical tool-name set repeating N iterations in a row → force-synthesise.
    const iterToolNames = llmResponse.tool_calls.map(tc => tc.name);
    const iterToolSet = [...iterToolNames].sort().join(",");
    const iterToolSetFullyBoundedByPerTurnCaps = iterToolNames.length > 0
      && iterToolNames.every((toolName) => getPerTurnToolCallLimit(toolName) !== undefined);
    _iterationToolSets.push(iterToolSet);
    if (_iterationToolSets.length > ITERATION_LOOP_THRESHOLD) _iterationToolSets.shift();
    if (
      !iterToolSetFullyBoundedByPerTurnCaps &&
      _iterationToolSets.length >= ITERATION_LOOP_THRESHOLD &&
      _iterationToolSets.every(s => s === _iterationToolSets[0])
    ) {
      logAudit("tool_loop_detected", {
        reason: "iteration_tool_set_repeat",
        toolSet: iterToolSet,
        iterations: iterationCount,
      }, { sessionId: session.id, severity: "warn" });
      if (workflowStepStartBackstop("iteration_tool_set_repeat")) continue;
      if (await planContinuationAtBrake("iteration_tool_set_repeat", [...new Set(iterToolNames)])) continue;
      log.warn({ iterationCount, toolSet: iterToolSet }, "Same tool-call set repeated across iterations — forcing synthesis");
      terminalFinishReason = "iteration_tool_set_repeat";
      break; // falls through to forceSynthesis below
    }

    // (b) Per-tool consecutive-iteration streak — catches "growing" patterns where the
    //     overall tool set changes each iteration but the same core tools keep appearing.
    //     Skip tools that already have a per-turn limit — those are bounded by the limit
    //     and handled by the all-blocked-iterations guard above.
    {
      const currentIterTools = new Set(llmResponse.tool_calls.map(tc => tc.name));
      for (const toolName of currentIterTools) {
        if (!getPerTurnToolCallLimit(toolName)) {
          _toolIterationStreak.set(toolName, (_toolIterationStreak.get(toolName) ?? 0) + 1);
        }
      }
      // Reset streak for tools NOT called in this iteration
      for (const [toolName] of _toolIterationStreak) {
        if (!currentIterTools.has(toolName)) _toolIterationStreak.delete(toolName);
      }
      let streakLoop = false;
      let streakTool = "";
      for (const [toolName, streak] of _toolIterationStreak) {
        if (streak >= TOOL_STREAK_THRESHOLD) {
          logAudit("tool_loop_detected", {
            reason: "tool_streak_across_iterations",
            tool: toolName,
            consecutiveIterations: streak,
            iterations: iterationCount,
          }, { sessionId: session.id, severity: "warn" });
          log.warn({ toolName, streak, iterationCount }, "Tool repeated across too many consecutive iterations — forcing synthesis");
          streakLoop = true;
          streakTool = toolName;
          break;
        }
      }
      if (streakLoop && workflowStepStartBackstop("tool_streak_across_iterations")) continue;
      if (streakLoop && await planContinuationAtBrake("tool_streak_across_iterations", [streakTool])) continue;
      if (streakLoop) {
        loopBrakeExit = "tool_streak_across_iterations";
        // The turn ended at the brake, not at the iteration cap (LOOP_BRAKE_FINISH_REASONS).
        terminalFinishReason = "tool_streak_across_iterations";
        break; // falls through to forceSynthesis below
      }
    }
  }

  // ONE CORRECTIVE CHANCE BEFORE A LOOP BRAKE'S SYNTHESIS, FOR A TURN NO SPECIALIST WORKED ON.
  // An orchestration_only turn without --auto is not forced to delegate, and the orchestrator holds
  // no file tool. In the E2E run of 2026-10-10 "change the heading in <file>" called search_tools,
  // then wrote "the heading was updated" into memory three times until the streak brake stopped it,
  // and "list the folder <path>" called execute_plan with no plan and memory_store with no content
  // until every call was blocked twice. Both went to the synthesis with nothing delegated, and the
  // answers said only that no tool had run: nobody had looked at the workspace, although the
  // discovery prefetch had admitted content_writer, and report_writer_agent, document_intake and
  // code_analyst, for those requests.
  // The original request is re-dispatched once through delegate_to_agent with no agent named
  // (runCorrectiveReroute), and the specialist's answer is shipped. Not one more forced iteration:
  // the turn's own tool choices were the loop, its history now holds the false memory notes, and
  // the reroute's routing reads the request as the user wrote it. Not a build (runCorrectiveBuild):
  // it would create the file the user asked to change. Only where the prefetch admitted an agent
  // (routing has a specialist to give it), on a turn that has delegated nothing, run no workflow and
  // retrieved no evidence of its own (a turn that searched its documents until the brake answers
  // from them, as before), outside workflows and --agent turns. When it returns nothing shippable,
  // the synthesis below runs as before, with the specialist's result in its history. Not after a
  // Stop: a graceful Stop only latches and does not end this loop, and a looping turn is the kind a
  // user stops; a new delegation is what the Stop asked not to have.
  let loopBrakeRerouteAnswer: string | null = null;
  if (
    loopBrakeExit !== undefined
    && activeMainAssistantToolMode === "orchestration_only"
    && !unattended
    && _turnDelegationCount === 0
    && !workflowRunCompletedThisTurn
    && !isWorkflowExecutionTurn
    && directiveAgent === undefined
    && !_turnRetrievalReachedModel
    && !_turnRetrievedKnowledgeBaseContent
    && prefetchAdmittedAgentCount > 0
    && !signal.aborted
    && !longRunningGenerationManager.isStopRequested(session.id)
  ) {
    loopBrakeRerouteAnswer = await runCorrectiveRerouteImpl(correctiveCtx, "loop_brake", { brake: loopBrakeExit });
    // The blocked-calls instruction says NOTHING was created or changed: after a specialist ran,
    // that is no longer known.
    if (loopBrakeRerouteAnswer === null && terminalFinishReason === "all_tool_calls_blocked") {
      terminalSynthesisInstruction = limitTerminalSynthesisInstruction;
    }
  }

  // Exceeded max iterations (or iteration-level loop) — force a synthesis response from the LLM
  opts.onStatus?.({ phase: "synthesizing", message: localizedFixedText(TURN_STATUS.finalSynthesis), iteration: iterationCount });
  const terminalDelegateEvidence = findRecentDelegateEvidence(session.getHistory(), { scopeToCurrentTurn: true });
  // "NOTHING was created or changed" is no longer known once a specialist or a workflow has run.
  if (opts.stage && terminalFinishReason === "all_tool_calls_blocked" && (_turnDelegationCount > 0 || workflowRunCompletedThisTurn)) {
    terminalSynthesisInstruction = limitTerminalSynthesisInstruction;
  }
  const terminalSharedFactsEvidence = await getSharedFactsEvidenceForFinalSynthesis(session.id);
  const terminalEvidenceBackstop = chooseBetterRecoveryEvidence(
    terminalDelegateEvidence,
    terminalSharedFactsEvidence,
    { preferHigherScore: false },
  );
  // Not on a turn whose deliverables are attached files: the instruction written for it asks for the
  // answer and the file list, and the bypass shipped the job's whole answer, its files' text among
  // it, as the reply instead (audit 2445da2e).
  const terminalEvidenceAnswers = !(terminalFinishReason === "synthesis_required_tool_call_rejected" && terminalInstructionNamesAttachedFiles)
    && shouldBypassTerminalSynthesisWithEvidence(terminalFinishReason, terminalEvidenceBackstop);
  const bypassTerminalSynthesis = terminalEvidenceAnswers && !endedWithoutCalculation && !besideStage() && !SYNTHESIS_FIRST_GIVE_UP_REASONS.has(terminalFinishReason);
  let synthesized = loopBrakeRerouteAnswer ?? (bypassTerminalSynthesis
    ? null
    : await forceSynthesis(
        session, provider, signal, terminalSynthesisInstruction,
      ));
  // Honesty guard for terminal turns that did NOT deliver the user's NEW request,
  // yet "answer" by re-pasting an EARLIER turn's deliverable summary almost verbatim —
  // shipping a stale false success. First seen on all_tool_calls_blocked (audit
  // 43b3ec65 turn 3), but the SAME reship happens when a turn ends with tool calls
  // rejected after synthesis was required (audit f6e10341 turn 2: "add images"
  // produced only a sidecar JSON yet the answer re-pasted the turn-1 "presentation
  // created" summary) or hits the iteration limit. So fire across that whole "nothing
  // was actually delivered for THIS request" terminal set, not just the blocked path.
  // The corrective pass keeps the user's language and does NOT assert "nothing was
  // created" (a sidecar may have been written) — only that the prior deliverable was
  // not updated as the stale copy implied.
  const REGURGITATION_GUARD_REASONS = new Set([
    "all_tool_calls_blocked",
    "synthesis_required_tool_call_rejected",
    "max_tool_iterations",
    ...LOOP_BRAKE_FINISH_REASONS,
    "delegation_failures_terminal",
  ]);
  // The loop-brake reroute's answer is the specialist's, written this turn for this request, and it
  // ships as written. The backstops below replace a weak SYNTHESIS: a reply under 300 characters, a
  // copy of an earlier answer. The honest answers the reroute exists for are short ("<file> does not
  // exist in the workspace; nothing was changed"), and a request asked again is answered again. A
  // review reproduction shipped neither: the orchestrator's narration beside its looping calls ("the
  // heading was updated", 259 characters) replaced the answer, and a fresh synthesis replaced that.
  // It arrives without delegate_to_agent's "[agent]:" label and routing note (runCorrectiveReroute):
  // with the label in front, the raw-dump guard below took the answer for a tool dump.
  const rerouteAnswered = loopBrakeRerouteAnswer !== null;
  if (
    !rerouteAnswered
    && REGURGITATION_GUARD_REASONS.has(terminalFinishReason)
    && synthesized
    && looksLikeRegurgitatedPriorAnswer(synthesized, session.getHistory())
  ) {
    logAudit("guardrail_flagged", {
      type: "blocked_turn_regurgitated_prior_answer",
      finishReason: terminalFinishReason,
      synthesizedLength: synthesized.length,
    }, { sessionId: session.id, channel: session.channel, severity: "warn" });
    const honest = await forceSynthesis(
      session, provider, signal,
      "Your previous draft re-pasted an earlier turn's answer almost verbatim, which falsely implies the user's NEW request in THIS turn was already carried out. Do NOT ship that stale copy. "
      + `Reply briefly and honestly ${IN_REPLY_LANGUAGE}: describe only what actually happened in THIS turn (what, if anything, was produced or attempted this turn), and if the requested change was NOT applied to the deliverable, say so plainly and offer to delegate it to the right specialist so it gets done. `
      + "Do NOT re-paste the earlier deliverable as if it had been updated, do NOT invent a file path, and do NOT claim a success you cannot point to in this turn's own results.",
    );
    synthesized = (honest && !looksLikeRegurgitatedPriorAnswer(honest, session.getHistory()))
      ? honest
      : "I didn't actually apply that change in this turn, and I won't restate the earlier result as if it had been updated. Confirm and I'll delegate the work to the right specialist so it gets done.\n\nIch habe die Änderung in diesem Schritt nicht tatsächlich angewendet und gebe das frühere Ergebnis nicht als aktualisiert aus. Bestätige bitte, dann delegiere ich die Arbeit an den passenden Spezialisten.";
  }
  // When we have evidence in scope, prefer it over the generic
  // "I've gathered partial results" message — that string was correct
  // about what happened but threw away the partial results.  Only fall
  // back to the static message when no usable evidence exists.
  // The bypass evidence is often a raw shared-facts dump (`- auto_xxx_xxx:
  // <tool tag> <content>` with mid-word "..." cuts). Surfacing that
  // verbatim looks like debug output to the user. Reformat it into a
  // readable list with a clear "the run stopped before the task was finished"
  // preamble before it becomes the final answer. The same evidence is the fallback of a synthesis
  // asked first (SYNTHESIS_FIRST_GIVE_UP_REASONS) that brought no answer.
  const fallbackMsg = (terminalEvidenceAnswers && terminalEvidenceBackstop)
    ? formatRecoveryEvidenceForFinalUser(terminalEvidenceBackstop.evidence)
    : terminalFinishReason === "max_tool_iterations" || LOOP_BRAKE_FINISH_REASONS.includes(terminalFinishReason)
      ? "I've gathered partial results but reached the tool-call limit. Please review the tool outputs above for details."
      : resolveEmptyAssistantResponseFallback("", "", session);
  // Second-chance evidence backstop.  Even when the synthesis call ran,
  // it often comes back with an apologetic 50-200 char reply while
  // substantial structured evidence sits in the transcript — the exact
  // "all the info, no answer" failure mode operators report.  When the
  // synthesis is underpowered AND we have evidence available, prefer the
  // evidence.  Strictly post-hoc — doesn't change cases where synthesis
  // genuinely produced a real answer.
  //
  // Raw-dump guard (Fix 4 — audit bcb417e4): the backstop evidence is often a raw
  // tool-result dump (raw web search block, recovered page chrome, or a delegate
  // preview whose tool-result content was selected instead of a curated summary).
  // When the synthesis call ran but produced nothing, the old code shipped that
  // dump verbatim to the user as the "answer". The same trap exists for the
  // suppressed-text path below. Disable the backstop when its candidate looks
  // like a raw dump; the later `looksLikeRawToolEvidenceDump` guard will then
  // reformat the (now raw) final candidate into the honest research-gathered
  // fallback, and the "raw_tool_evidence_dump_suppressed" audit event fires.
  const evidenceLooksRaw = terminalEvidenceBackstop
    ? (looksLikeRawSharedFactsDump(terminalEvidenceBackstop.evidence)
        || looksLikeRawToolEvidenceDump(terminalEvidenceBackstop.evidence)
        || looksLikeRawWorkspaceToolDump(terminalEvidenceBackstop.evidence))
    : false;
  const suppressedTextLooksRaw = lastSuppressedAssistantText !== null
    && lastSuppressedAssistantText.length >= 200
    && looksLikeRawToolEvidenceDump(lastSuppressedAssistantText);
  if (evidenceLooksRaw) {
    logAudit("guardrail_flagged", {
      type: "raw_evidence_backstop_disabled",
      finishReason: terminalFinishReason,
      evidenceLength: terminalEvidenceBackstop?.evidence.length ?? 0,
      evidenceItems: terminalEvidenceBackstop?.itemCount ?? 0,
    }, { sessionId: session.id, severity: "warn" });
  }
  if (suppressedTextLooksRaw) {
    logAudit("guardrail_flagged", {
      type: "raw_suppressed_text_backstop_disabled",
      finishReason: terminalFinishReason,
      suppressedTextLength: lastSuppressedAssistantText?.length ?? 0,
    }, { sessionId: session.id, severity: "warn" });
  }
  // A short reply on a turn whose deliverables are attached files is what it was asked for, the
  // files listed: replaced by the evidence it shipped the files' text instead. So is one that gives the
  // values and says that their total could not be calculated.
  const synthesisUnderpowered = looksLikeUnderpoweredSynthesis(synthesized, {
    shortByDesign: endedWithoutCalculation || collectTurnArtifactAttachments(session).length > 0,
  });
  const useEvidenceOverSynthesis = !bypassTerminalSynthesis
    && !rerouteAnswered
    && terminalEvidenceBackstop
    && !evidenceLooksRaw
    && synthesisUnderpowered;
  // Last-resort: the runtime suppresses the model's text when it's
  // emitted alongside tool calls (correct in the common case — that text
  // is usually narration like "I'll call X next").  But after several
  // iterations of suppression the most recent suppressed content is
  // typically the closest thing to a real answer the model produced.
  // When BOTH the synthesis call AND the evidence backstop are unavailable
  // (or when synthesis is underpowered AND no delegate evidence exists),
  // surface that suppressed text as the response.
  const useSuppressedTextOverSynthesis = !bypassTerminalSynthesis
    && !rerouteAnswered
    && !useEvidenceOverSynthesis
    && lastSuppressedAssistantText !== null
    && !suppressedTextLooksRaw
    && lastSuppressedAssistantText.length >= 200
    && synthesisUnderpowered;
  if (useEvidenceOverSynthesis && terminalEvidenceBackstop) {
    logAudit("sub_agent_synthesis_forced", {
      reason: "underpowered_synthesis_replaced_with_evidence",
      finishReason: terminalFinishReason,
      synthesizedLength: synthesized?.length ?? 0,
      evidenceLength: terminalEvidenceBackstop.evidence.length,
      evidenceItems: terminalEvidenceBackstop.itemCount,
    }, { sessionId: session.id, severity: "warn" });
  } else if (useSuppressedTextOverSynthesis && lastSuppressedAssistantText !== null) {
    logAudit("sub_agent_synthesis_forced", {
      reason: "underpowered_synthesis_replaced_with_suppressed_text",
      finishReason: terminalFinishReason,
      synthesizedLength: synthesized?.length ?? 0,
      suppressedTextLength: lastSuppressedAssistantText.length,
    }, { sessionId: session.id, severity: "warn" });
  }
  const evidenceForUserDisplay = terminalEvidenceBackstop
    ? formatRecoveryEvidenceForFinalUser(terminalEvidenceBackstop.evidence)
    : undefined;
  const finalCandidate = useEvidenceOverSynthesis && evidenceForUserDisplay
    ? evidenceForUserDisplay
    : useSuppressedTextOverSynthesis && lastSuppressedAssistantText !== null
      ? lastSuppressedAssistantText
      : (synthesized ?? fallbackMsg);
  // A synthesis that is only step narration ("Let me compile the final report now.") is no answer
  // on a turn that is already over its budget — the sanitizer no longer empties it (2026-10-05),
  // so the fallback is chosen here, as the emptied text used to choose it.
  const sanitizedFinalCandidate = sanitizeUserFacingAssistantResponse(finalCandidate, iterationCount);
  const normalizedFinalMsg = sanitizedFinalCandidate && !isExecutionChatterOnly(sanitizedFinalCandidate)
    ? sanitizedFinalCandidate
    : fallbackMsg;
  const evidenceBackstopMsg = looksLikeGenericNoUsableReply(normalizedFinalMsg)
    ? (evidenceForUserDisplay ?? resolveEmptyAssistantResponseFallback("", "", session))
    : normalizedFinalMsg;
  // Auto-build-after-research (orchestration.autoBuildAfterResearch): on a slow backend,
  // research alone can consume the whole turn and the forced terminal synthesis then
  // ships the gathered evidence without ever reaching the artifact-build step. When the
  // user's ORIGINAL request asked to create a concrete artifact, the turn is
  // source-sensitive, research produced curated findings, and NO artifact was produced
  // this turn, auto-run ONE content_writer build from the gathered facts before shipping
  // (audit 33df2aec: a "create a verified reveal.js deck" turn spent ~7 min researching,
  // then shipped a raw search dump and never built the deck). Mirrors autoResearchOnRefusal;
  // degrades to the honest research-gathered fallback if the build produces nothing.
  let autoBuildFinalMsg: string | null = null;
  const curatedForBuild = terminalSharedFactsEvidence
    && !looksLikeRawToolEvidenceDump(terminalSharedFactsEvidence.evidence)
    ? terminalSharedFactsEvidence.evidence
    : null;
  // Completion QA gate (terminal path): the user asked to CREATE an artifact and NONE was
  // produced this turn → run ONE corrective build before shipping (via the shared
  // runCorrectiveBuild helper, which picks web_coder / backend_coder / content_writer by
  // deliverable type). A source-sensitive turn must have gathered ≥3 curated facts first
  // (never build from nothing and risk fabrication); a non-source-sensitive build request
  // can build directly. Degrades to the honest research-gathered fallback below if the build
  // still produces nothing. What belongs on another machine is not built here, nor is a file where
  // the picture an agent took is what was wanted (agent/work-elsewhere.ts).
  {
    const turnWantsArtifact = deliverableIntent.wantsArtifact || deliverableIntent.wantsComposedGuide;
    const isAppBuild = deliverableIntent.isAppBuild;
    // Best facts to build from: curated shared facts if present, else the assembled research
    // answer this turn produced (the delegated researcher's result, full of sourced facts).
    // This matters because an architect-fallback EPHEMERAL researcher's auto-shared findings
    // do NOT land in the parent's shared-facts store (audit 9b5196ad: bestAutoMatchScore 0.25
    // → ephemeral → terminalSharedFactsEvidence empty → the build gate was starved and the app
    // never got built), yet the facts ARE in the assembled answer. Build from that.
    // Beside a stage the answer is one sentence: there the evidence itself.
    const assembled = besideStage() ? terminalEvidenceBackstop?.evidence : evidenceBackstopMsg;
    const buildContext = curatedForBuild ?? (assembled && !looksLikeRawToolEvidenceDump(assembled) ? assembled : "");
    const hasResearchBackedFacts = !!curatedForBuild && (terminalSharedFactsEvidence?.itemCount ?? 0) >= 3;
    // An interactive/served APP MUST end as a real file. Build it whenever we have ANY non-dump
    // context to build from — do NOT require curated shared facts (gated by finalResponseQaGate).
    // A non-app source-sensitive deliverable (sourced doc/deck) keeps the conservative
    // gather-facts-first rule under autoBuildAfterResearch to avoid fabricating a sourced
    // document. Non-source-sensitive artifact requests build directly.
    const effOrch = effectiveOrchestration();
    const buildEnabled = initialDynamicGuidance?.sourceSensitive
      ? (isAppBuild
          ? (effOrch.finalResponseQaGate && buildContext.trim().length > 0)
          : (effOrch.autoBuildAfterResearch && hasResearchBackedFacts))
      : effOrch.finalResponseQaGate;
    if (
      buildEnabled
      && turnWantsArtifact
      && collectTurnArtifactAttachments(session).length === 0
      && !signal.aborted
      && !(await elsewhere.nothingToBuildHere(evidenceBackstopMsg))
    ) {
      autoBuildFinalMsg = await runCorrectiveBuild(buildContext);
    }
  }

  // Last-resort guard: a raw tool-result dump (web_fetch page chrome, search-result
  // blocks, recovered-evidence scaffolding) must never be the user-facing answer
  // (audit 003f5aeb: every Dresden run, when the artifact build failed, shipped the raw
  // Dresden_Castle Wikipedia nav menu verbatim). Replace it with the curated, sourced
  // findings under an honest could-not-finish preamble, or an honest status when nothing
  // clean was gathered. Structural detection only — topic- and site-agnostic.
  let presentableFinalMsg: string = autoBuildFinalMsg
    ?? (endedWithoutCalculation && (synthesisUnderpowered || normalizedFinalMsg === fallbackMsg)
      ? withMissingCalculationNote(evidenceBackstopMsg)
      : evidenceBackstopMsg);
  if (!autoBuildFinalMsg && looksLikeRawToolEvidenceDump(presentableFinalMsg)) {
    const curated = terminalSharedFactsEvidence
      && !looksLikeRawToolEvidenceDump(terminalSharedFactsEvidence.evidence)
      ? terminalSharedFactsEvidence.evidence
      : null;
    logAudit("guardrail_flagged", {
      type: "raw_tool_evidence_dump_suppressed",
      finishReason: terminalFinishReason,
      dumpLength: presentableFinalMsg.length,
      curatedFacts: terminalSharedFactsEvidence?.itemCount ?? 0,
    }, { sessionId: session.id, channel: session.channel, severity: "warn" });
    presentableFinalMsg = buildResearchGatheredFallback(curated, deliverableIntent.wantsArtifact);
    // The turn's answer did not reach the user, whatever the fallback says: its scorecard is partial.
    turnQualitySignals.answerWithheld = "raw_tool_output";
  }
  // Fabricated-inline-artifact guard: a turn that RESEARCHED (≥1 curated shared fact) but
  // produced NO real artifact (the build was stopped/blocked/never ran) sometimes has the
  // model hand-write the whole deliverable inline (a full <!DOCTYPE html> application
  // document) from training data and present it as the verified result (audit 453a263e: the
  // operator Stopped mid-research, the auto-build was correctly blocked, and synthesis pasted
  // a fabricated reveal.js deck repeating the Permoser→Neumann error + an invented source URL
  // — no workspace file, false "verified" claim). Replace it with the honest curated-facts
  // fallback: the verified findings + real sources, stating the file was not built this turn.
  // Trigger is PURELY STRUCTURAL — curated-facts count + zero attachments + no build ran + a
  // full inlined HTML document (looksLikeInlinedAppDocument, the never-legit-inline signal, so
  // no bilingual wantsArtifact keyword gate is needed to keep it precise). The de-lex hardwired
  // sourceSensitive off, killing this guard; revived here without that dead gate. Default OFF
  // (it replaces an answer) — pass^k-gated via inlineArtifactFabricationGuard.
  if (
    getConfig().orchestration?.inlineArtifactFabricationGuard === true
    && !autoBuildFinalMsg
    && (terminalSharedFactsEvidence?.itemCount ?? 0) >= 1
    && collectTurnArtifactAttachments(session).length === 0
    && looksLikeInlinedAppDocument(presentableFinalMsg)
  ) {
    const curatedForHonest = terminalSharedFactsEvidence
      && !looksLikeRawToolEvidenceDump(terminalSharedFactsEvidence.evidence)
      ? terminalSharedFactsEvidence.evidence
      : null;
    if (curatedForHonest) {
      logAudit("guardrail_flagged", {
        type: "inline_artifact_fabrication_suppressed",
        answerLength: presentableFinalMsg.length,
        curatedFacts: terminalSharedFactsEvidence?.itemCount ?? 0,
      }, { sessionId: session.id, channel: session.channel, severity: "warn" });
      presentableFinalMsg = buildResearchGatheredFallback(curatedForHonest);
      // As at the raw-dump guard above: the answer did not ship, so the turn did not complete.
      turnQualitySignals.answerWithheld = "fabricated_inline_artifact";
    }
  }
  // Converge on the SAME terminal treatment as the normal in-loop exit
  // (applyTerminalResponseGuards → finalizeSuccessfulTurn) instead of a hand-rolled
  // finalization that had drifted from it. `presentableFinalMsg` was CONSTRUCTED from
  // gathered evidence above (corrective build / evidence-gathered fallback), so
  // skipDraftRecovery=true suppresses only the synthesis from the shared facts inside the
  // guards (it would write anew what we already built) — while every other
  // check the old tail SKIPPED now runs: whether the answer is honest about failed work,
  // citation honesty, the QA delivery gate + its family, deliverable consistency, output
  // redaction, the honesty banner.
  // finalizeSuccessfulTurn then restores the turn_scorecard + learning signals the
  // hand-rolled emit also dropped. The three loop-scoped guard inputs that are not in
  // scope here are supplied safely: currentTurnHasExecutableOrchestration is recomputed;
  // autoResearchAnswer is null (the constructed
  // message must not be overridden); releasedWithoutResearchEvidence is false (the
  // backstop already carries its own honesty via the fallbacks above).
  const backstopOutputScan = scanOutput(presentableFinalMsg);
  const backstopGuardCtx: TerminalGuardContext = {
    signal,
    session,
    turnStartedAtMs: turnStartedAt,
    provider,
    userMessage,
    toolContext,
    deliverableIntent,
    initialDynamicGuidance,
    upfrontSourceSensitive,
    rawResponse: presentableFinalMsg,
    iterationCount,
    effectiveToolIterations: iterationCount,
    terminalFinishReason,
    toolCallsRequested,
    currentTurnHasExecutableOrchestration: delegatedBeyondCalculation() || workflowRunCompletedThisTurn,
    forcedSynthesisFired: _forcedSynthesisFired,
    consecutiveDelegationFailures: _consecutiveDelegationFailures,
    turnToolCallCounts: _turnToolCallCounts,
    turnShareFindingCount: _turnShareFindingCount,
    turnKnowledgeBaseSourceUrls: _turnKnowledgeBaseSourceUrls,
    workflowRunCompletedThisTurn,
    releasedWithoutResearchEvidence: false,
    autoResearchAnswer: null,
    outputScan: backstopOutputScan,
    skipDraftRecovery: true,
    getTurnDelegationCount: () => _turnDelegationCount,
    getTurnCalculatorDelegationCount: () => _turnCalculatorDelegations,
    getQaCorrectiveBuildUsed: () => qaCorrectiveBuildUsed,
    incrementDelegationCount: () => { _turnDelegationCount += 1; },
    guardrailEvents,
    finalizeUserFacingAssistantResponse,
    forceSynthesis,
    collectTurnArtifactAttachments,
    elsewhere,
    runQaDeliveryGate: runQaDeliveryGateForTurn,
    runDeliverableConsistencyGate,
    runCorrectiveBuild,
    runCorrectiveReroute,
    logWarn: (obj, msg) => log.warn(obj, msg),
    scorecardSignals: turnQualitySignals,
  };
  const finalMsg = await applyTerminalResponseGuards(backstopGuardCtx);
  if (opts.onChunk) opts.onChunk(finalMsg);

  return finalizeSuccessfulTurn({
    session,
    finalResponse: finalMsg,
    persistTurnState: persistAssistantTurnState,
    getTurnSwarmState,
    turnStartedAt,
    firstModelResponseMs,
    llmCalls,
    llmTimeMs,
    toolCallsRequested,
    toolExecutionTimeMs,
    lastPromptMetrics,
    finishReason: terminalFinishReason,
    iterationCount,
    totalUsage,
    delegationCount: _turnDelegationCount,
    shareFindingCount: _turnShareFindingCount,
    forcedSynthesisFired: _forcedSynthesisFired,
    consecutiveDelegationFailures: _consecutiveDelegationFailures,
    sharedFindingsThisTurn,
    freshnessSensitive: initialDynamicGuidance?.freshnessSensitive ?? false,
    injectedSkillSlugs,
    heldOutSkillSlugs,
    injectedTrajectoryIdentity: shownTrajectoryIdentity,
    userMessage,
    guardrailEvents,
    artifactCount: collectTurnArtifactAttachments(session).filter((artifact) => artifact["isDirectory"] !== true).length,
    qualitySignals: turnQualitySignals,
    delegatedFiguresUnobserved: _turnDelegatedFiguresUnobserved,
  });
}

/**
 * Inject a synthesis prompt and make one final LLM call with no tools.
 * Used when the turn hits max iterations or is cancelled mid-flight.
 * Returns null if the synthesis call itself fails or is aborted.
 */
/**
 * Compact system prompt for a TERMINAL synthesis call (forceSynthesis, no tools).
 * Such a call cannot route or delegate, so the full ~24.7K orchestrator prompt
 * (routing, swarm rules, tool discipline, agent/tool discovery, orchestration
 * strategy, memory mechanics) is pure prefill weight on a slow local model. This
 * keeps only what shaping the FINAL answer needs: identity/voice, language
 * mirroring, output format, and the grounding / full-coverage / no-truncation
 * rules that stop the synthesis from hallucinating or dropping sourced facts
 * (the spirit of the base prompt's Core Principles + full-coverage-synthesis
 * rules). S1 of staged orchestration (docs/staged-orchestration.md); gated by
 * orchestration.leanSynthesisPrompt (default off; pass^k before default-on).
 */
export function buildLeanSynthesisPrompt(opts: { assistantName?: string } = {}): string {
  return [
    "You are the main assistant inside StarlingAI. The orchestration for this turn is done — you are now writing the FINAL answer for the user from the evidence already gathered in this conversation (tool results and shared findings). You have no tools in this step: do not plan, route, delegate, or describe next actions; just deliver the answer.",
    opts.assistantName ? `Be direct, accurate, and concise. If asked your name, you are "${opts.assistantName}".` : "Be direct, accurate, and concise.",
    `${buildReplyLanguageRule()} Format in Markdown — use headings, lists, tables, and fenced code blocks with language tags where they add clarity.`,
    "GROUNDING: copy exact facts, names, numbers, values, statuses, and URLs from the tool-result evidence; never substitute values from your own knowledge. If a claim is not supported by the evidence in this conversation, omit it or mark it unverified.",
    "FULL COVERAGE: when the evidence is a list, table, or multi-source set, include EVERY item and EVERY source — do not keep only the first, drop the second half, or replace items with 'and others'.",
    "Never claim the evidence is 'truncated', 'cut off', 'abgeschnitten', or 'not visible' — the full results are in your context; relay every item, number, and URL, and do not append markers like '(truncated)'.",
  ].join("\n\n");
}

export async function forceSynthesis(
  session: AgentSession,
  /** The turn's orchestrator provider. No longer used — see the synthesis-provider comment
   *  below: this call must not run on the thinking-on orchestrator, and every one of the
   *  seventeen call sites passes that same provider. Kept in the signature (and in the
   *  ctx.forceSynthesis contract the extracted guard modules call through) rather than
   *  churning them all. */
  _provider: ChatProvider,
  signal: AbortSignal,
  instruction: string,
  /**
   * `history`: the messages the synthesis reads in place of the session's history, and then without
   * the shared findings. For a reply that must rest on given facts alone: the corrective build's
   * confirmation read the turn's earlier failures and told the user the file it had just written
   * was not created (turn-corrective.ts).
   */
  options: { history?: readonly LLMMessage[] } = {},
): Promise<string | null> {
  try {
    // Don't attempt synthesis if already aborted and we have nothing
    if (signal.aborted && session.getHistory().length < 3) return null;
    const sharedFindingsPrompt = options.history ? "" : await formatSharedFactsForFinalSynthesis(session.id);

    // S1 (staged orchestration): a forced-synthesis call runs with NO tools — it
    // cannot route or delegate — so the full ~24.7K orchestrator system prompt is
    // dead prefill weight. When orchestration.leanSynthesisPrompt is on, swap in a
    // compact synthesis-only prompt. Default off until pass^k-validated.
    let synthSystemPrompt = session.getSystemPrompt();
    if (getConfig().orchestration?.leanSynthesisPrompt) {
      let assistantName: string | undefined;
      try {
        const { loadMainAssistantPersonality } = await import("../personality/service.js");
        assistantName = loadMainAssistantPersonality().identity?.name || undefined;
      } catch { /* unnamed → omit */ }
      synthSystemPrompt = buildLeanSynthesisPrompt({ assistantName });
    }

    // The turn's reply-language line: the system prompt's rule names no default language, so a
    // message with no language of its own needs the line that does (reply-language.ts). It quotes
    // the message that opened the turn. The latest user-role message can be one the runtime wrote
    // while the turn ran (the frame around the person's mid-turn steering, the oversight redirect):
    // that one reads as English, and quoted it pointed the final answer at English system text with
    // the person's own words cut to a few letters (turn-boundary.ts).
    const history = session.getHistory();
    const turnMessage = history[currentTurnStartIndex(history)]?.content;
    const languageLine = typeof turnMessage === "string"
      ? ` ${buildTurnReplyLanguageInstruction(turnMessage, undefined, {
        firstTurn: isFirstUserTurn(history),
        userWords: currentRequestContext()?.userWords,
      })}`
      : "";
    // The person hears how this answer opens, as they would hear the loop's own.
    const spokenGuidance = spokenTurnGuidance(currentRequestContext()?.spoken);
    const spokenLine = spokenGuidance ? ` ${spokenGuidance}` : "";
    const stageAnswer = stageAnswerGuidance(currentRequestContext()?.stage);
    const stageLine = stageAnswer ? ` ${stageAnswer}` : "";
    // Inject a synthesize-now user message (not stored in permanent history)
    const messages: LLMMessage[] = [
      { role: "system", content: synthSystemPrompt },
      { role: "system", content: buildTemporalContextPrompt() },
      ...(sharedFindingsPrompt ? [{ role: "system" as const, content: sharedFindingsPrompt }] : []),
      ...(options.history ?? session.getCollapsedHistory()),
      { role: "user", content: `[SYSTEM INSTRUCTION — RESPOND NOW]: ${instruction} Before drafting, verify every assumption against the tool results and shared findings in this conversation. If a claim is not supported there, omit it or mark it unverified.${languageLine}${spokenLine}${stageLine}` },
    ];

    // No hard timeout on the synthesis call — the provider (LMStudio / API)
    // is responsible for its own request deadline, and large local GPU models
    // may need several minutes for a full context. A fixed JS timer here
    // aborts a still-running synthesis and returns null, causing the user to
    // see a raw evidence dump instead of a real answer.
    const synthAbort = new AbortController();

    // E25: prefer the synthesis-tier provider when configured — smaller,
    // instruction-tuned models produce tighter final answers and avoid the
    // reasoning-model tendency to re-narrate tool calls during rewrite.
    //
    // With no synthesis tier — which is every turn under an active model preset, since
    // getChatProviderForTier returns null there — `?? provider` handed a WRITING call to the
    // thinking-on orchestrator: rewrite prose from evidence already in the context, the exact
    // shape sub-agent.ts runs under SYNTHESIS_CALL_CONTROLS. It reasons its way through a rewrite
    // it has all the material for. The fallback below runs that call thinking-off instead.
    // Two honest notes on it: (1) forceSynthesis takes a ChatProvider, not a ModelConfig, so
    // there is no caller config in scope here — this rebuilds the orchestrator's own merged
    // config from agents.defaults.model (the main assistant has no model block of its own) with
    // the active preset applied; the turn-effort overlay it omits sets exactly the two fields
    // this call overrides anyway. (2) The controls are written out rather than taken from
    // tierModelDefaults("synthesis"), which is {}. That {} used to be what kept the QA VERDICT
    // calls below deliberating; they no longer lean on it — each verdict carries its own
    // per-call controls, thinking-off unless orchestration.qaVerdictReasoning is on (see
    // qaVerdictCallOptions).
    const synthesisProvider = getChatProviderForTier("synthesis")
      ?? createChatProvider({
        ...applyActiveModelPreset(getConfig().agents.defaults.model, getConfig()),
        enableThinking: false,
        reasoningEffort: "none",
      });

    // A message steered into the polish after the answer ends a rewrite there (steering-interrupt.ts).
    const stopFollowing = followSteeringInterrupt(synthAbort);
    try {
      // Labelled so its provider row reads callSite "synthesis", not the orchestrator's
      // main_turn: RequestCallSite had the label and nothing set it, so every rewrite, the QA
      // loop's included, was logged as though the orchestrator had made it.
      const response = await runWithCallAttribution({ callSite: "synthesis" }, () =>
        synthesisProvider.complete(messages, [], synthAbort.signal));
      const text = response.content?.trim();
      return text || null;
    } finally {
      stopFollowing();
      synthAbort.abort(); // release resources if call is still open
    }
  } catch {
    return null;
  }
}

/**
 * Per-call options for a QA VERDICT: the one-line PASS / FAIL: … reply of the delivery gate and
 * of the consistency gate. They used to run with the provider's own controls, which with no
 * synthesis tier means the thinking-on orchestrator: session f4ebf47b paid 30.1 s and 47.4 s for
 * two verdicts (1,646 and 2,682 completion tokens), 77 s of a 145 s turn. The owner then
 * measured the 35B serially on the same classification (2026-09-25): 1.4–5× faster with reasoning
 * off, and with it on it sometimes answered NOTHING, ~600 thinking tokens and empty content.
 *
 * Per-call controls, not a rebuilt provider, so the verdict still runs on the caller's own
 * provider — its preset scope, its effort overlay and its failover chain's circuit state, the
 * three things getChatProviderForTier's comment says a provider built from the defaults loses.
 * Both fields on purpose, as SYNTHESIS_CALL_CONTROLS: a graded pin in a config withholds the
 * enable_thinking flag, and "none" is the value that reaches the wire past it.
 * orchestration.qaVerdictReasoning brings the deliberation back without a code change.
 */
const QA_VERDICT_CONTROLS = { enableThinking: false, reasoningEffort: "none" } as const;

function qaVerdictCallOptions(): { controls: typeof QA_VERDICT_CONTROLS } | undefined {
  return effectiveOrchestration().qaVerdictReasoning === true ? undefined : { controls: QA_VERDICT_CONTROLS };
}

/**
 * Whether a repair rewrite states a figure that nothing in the conversation held — not the answer it
 * repaired, not a message or tool result of the session, not the system prompt (figuresNotIn). The
 * repair runs without tools, so such a figure is its own arithmetic, and the rewrite is refused: the
 * answer it was asked to repair ships instead. The reviewer's verdict is no source: its 227,30 was
 * the arithmetic that replaced a computed 227,40 (E2E 2026-10-12).
 */
function repairInventsFigures(session: AgentSession, current: string, candidate: string, repair: string): boolean {
  const invented = figuresNotIn(candidate, [
    current,
    session.getSystemPrompt(),
    ...session.getHistory().map((message) => (typeof message.content === "string" ? message.content : "")),
  ]);
  if (invented.length === 0) return false;
  logAudit("guardrail_flagged", { type: "repair_rewrite_invented_figures", repair, figures: invented.length }, {
    sessionId: session.id,
    channel: session.channel,
    severity: "warn",
  });
  return true;
}

/**
 * Final QA delivery gate (staged orchestration — docs/staged-orchestration.md).
 * After the existing correctness gates have refined `answer`, verify it against the
 * turn plan's acceptance criteria and loop ONE improvement pass per unmet round until
 * a QA check passes or the round budget is spent. The bounded fail-open loop lives in
 * qa-delivery-loop.ts; this supplies model-backed check (a verdict-only call on the
 * synthesis tier, thinking-off — see qaVerdictCallOptions) and improve (the established
 * forceSynthesis repair). Any error or
 * empty improvement ships the best answer so far — the gate never blocks delivery.
 */
async function runQaDeliveryGate(
  session: AgentSession,
  provider: ChatProvider,
  signal: AbortSignal,
  answer: string,
  criteria: string[],
  maxRounds: number,
  escalate?: (current: string, flaws: string, crit: string[]) => Promise<string | null>,
  requireEvidence = false,
  turnUserWords?: TurnUserWords,
  plannedWorkNotRun = false,
  recomputedFigures: readonly PlacedFigure[] = [],
): Promise<{ answer: string; changed: boolean; rounds: number; passed: boolean; status: QaVerdictStatus; evidence?: string; artifactProbeStatus: ArtifactProbeStatus; artifactProbeCount: number; escalated: boolean; unverified: boolean; noVerdict?: boolean; flaws?: string[]; repairSkipped?: "answer_exceeds_repair_budget" | "plan_steps_not_run"; repairWithheld?: boolean; shippedFlaws?: string; contests?: QaContestOutcome[] }> {
  const verdictProvider = getChatProviderForTier("synthesis") ?? provider;

  // Tool-equipped clean-context judge (orchestration.qaToolJudge): when this turn produced
  // inspectable artifacts, the verdict comes from a FRESH-context sub-agent that must OPEN
  // them (read_file/verify_app/url_inspect) instead of rating the answer's prose. Bounded
  // (one run, capped iterations/timeout), read-only tools, and fail-open: any error falls
  // back to the prose check below. Uses the same evidence-bearing verdict contract, so a
  // judge that never inspected anything yields a bare PASS → the requireEvidence gate
  // downgrades it to unverified like any other rubber stamp.
  const qaToolJudgeOn = effectiveOrchestration().qaToolJudge;
  // Enabling qaToolJudge forces evidence discipline on its OWN: an uninspected bare PASS from the
  // judge must still be downgraded to unverified, which previously only happened if the separate
  // qaEvidenceRequired flag was also on — contradicting the judge's contract. OR them here.
  //
  // qaStrictVerdicts belongs in the same OR, for the same reason and more sharply: strict's entire
  // contract is "a PASS carrying no verifiable evidence is not trusted". Without evidence being
  // REQUESTED, the reviewer is instructed to "reply exactly: PASS" — so every pass is bare by
  // construction, every bare pass is downgraded to unverified, and the user is told that every
  // answer is unconfirmed. The caveat then carries no information: it is a constant.
  //
  // Measured on this deployment, same prompt, 4 runs per arm (2026-09-08). Strict WITHOUT the
  // evidence request: 3 of 4 shipped the caveat, every one of them `status=unverified, rounds=0`
  // — a rubber stamp downgraded, not a finding; one of those answers carried exact versions,
  // release dates and two source URLs from 33 gathering calls and was still stamped "the QA check
  // did NOT confirm this answer against concrete evidence". Strict WITH it: 0 of 4 caveated —
  // two evidence-backed passes, and one genuine FAIL that ran 2 repair rounds and replaced a
  // fabricated release with an honest "not provided in current evidence". Turning the caveat off
  // would have hidden the symptom; asking for the evidence it demands is what makes it mean
  // something.
  const effectiveRequireEvidence = qaRequiresEvidence({
    requireEvidence,
    qaToolJudge: qaToolJudgeOn,
    qaStrictVerdicts: effectiveOrchestration().qaStrictVerdicts,
  });
  let artifactProbeStatus: ArtifactProbeStatus = qaToolJudgeOn ? "not_applicable" : "not_requested";
  let artifactProbeCount = 0;
  const toolJudgeCheck = async (current: string, crit: string[], refs: QaJudgeArtifactRef[]): Promise<QaVerdict> =>
    runQaToolJudgeCheck(current, crit, refs, async (task, allowedTools) =>
      runSubAgent({
        agentName: "qa_tool_judge",
        task,
        parentSessionId: session.id,
        workspacePath: session.getWorkspacePath(),
        userId: session.userId,
        identity: session.identity(),
        signal,
        maxIterationsOverride: 5,
        turnTimeoutOverrideMs: 120_000,
        inlineConfig: {
          description: "Independent QA verifier with read-only inspection tools (fresh context)",
          capabilities: [],
          tags: [],
          systemPrompt: "You are a rigorous, independent QA verifier. Inspect every deliverable with your tools BEFORE judging; never trust the answer's own claims. Output ONLY the single-line verdict you were asked for.",
          tools: [...allowedTools],
          maxIterations: 5,
          container: { disabled: true, enabled: false, image: "starlingai/agent-worker:dev", memoryMb: 512, cpus: 0.5, timeoutMs: 60_000 },
        },
      }));

  // What the last prose verdict was shown, for a contest of it (orchestration.qaContest): its second
  // look gets the same blocks, and its quotes are checked against the same source. Null when the
  // last verdict came from elsewhere (a probe, the tool judge), which a quote cannot answer.
  type ProseVerdictInput = { disputedEvidenceBlock: string; turnRecordBlock: string; sourceBlock: string };
  let lastProseVerdict: ProseVerdictInput | null = null;
  // The answer as the person gets it, with what stands beside it on a stage (agent/stage.ts).
  const asShown = (current: string): string => currentRequestContext()?.stage?.withShown(current) ?? current;

  const proseVerdict = async (current: string, crit: string[], input: ProseVerdictInput, contestBlock?: string): Promise<QaVerdict> => {
    const instruction = buildQaVerdictInstruction({
      criteria: crit,
      answer: asShown(current),
      requireEvidence: effectiveRequireEvidence,
      ...input,
      ...(contestBlock ? { contestBlock } : {}),
    });
    const messages: LLMMessage[] = [
      { role: "system", content: QA_VERDICT_SYSTEM_PROMPT },
      { role: "user", content: instruction },
    ];
    const abort = new AbortController();
    const stopFollowing = followSteeringInterrupt(abort);
    try {
      const resp = await timedQaModelCall(() => runWithCallAttribution({ callSite: "qa", agentName: "qa_verdict" }, () =>
        verdictProvider.complete(messages, [], abort.signal, qaVerdictCallOptions())));
      return parseQaVerdict(resp.content ?? "");
    } finally {
      stopFollowing();
      abort.abort();
    }
  };

  const check = async (current: string, crit: string[]): Promise<QaVerdict> => {
    lastProseVerdict = null;
    if (signal.aborted) return { pass: true, noVerdict: true }; // fail open on abort — nobody judged it
    // QA-304: deterministic artifact probes run FIRST — no model call. A broken,
    // truncated, or dead artifact is an objective FAIL with reproducible receipts
    // that no reviewer prose can rubber-stamp past; passing receipts become
    // evidence for the verdict.
    if (effectiveOrchestration().qaDeterministicProbes) {
      const probeRefs = collectJudgeableArtifactRefs(collectTurnArtifactAttachments(session));
      if (probeRefs.length > 0) {
        const report = await probeArtifacts(probeRefs, { workspacePath: session.getWorkspacePath() });
        artifactProbeCount = report.probedCount;
        if (report.status === "fail") {
          artifactProbeStatus = "fail";
          const failures = report.receipts.filter((receipt) => receipt.status === "fail")
            .map((receipt) => `${receipt.target}: ${receipt.detail}`).slice(0, 4).join("; ");
          // Detection, not repair: this event fires the moment a probe fails, before
          // anything has been fixed. It logged as flow_verification_repaired, so the
          // audit trail asserted a repair that had not happened (and, on this path,
          // could not — the QA loop's improve() rewrites text, never the file).
          logAudit("artifact_verification_failed", {
            reason: "artifact_probe_failed",
            failures,
            probedCount: report.probedCount,
          }, { sessionId: session.id, severity: "warn" });
          return { pass: false, flaws: `Deterministic artifact probes failed: ${failures}` };
        }
        artifactProbeStatus = "pass";
      }
    }
    // Recompute the artifact refs EACH round from the live session, so a coordinator-escalation
    // round that rebuilt the deliverable to a new artifact path is inspected — not the superseded
    // originals frozen at gate entry.
    const toolJudgeRefs = qaToolJudgeOn
      ? collectJudgeableArtifactRefs(collectTurnArtifactAttachments(session))
      : [];
    // The files this turn produced, as their tools recorded them, and the user's own words. The
    // criteria and the answer are both the orchestrator's account; this is what they are checked
    // against. Read each round, so a file an escalation round produced is on it — and handed to
    // whichever verdict runs, the tool-equipped judge included.
    const turnRecordBlock = formatQaTurnRecord(session.getHistory(), turnUserWords);
    if (toolJudgeRefs.length > 0) {
      artifactProbeCount = toolJudgeRefs.length;
      try {
        const verdict = await toolJudgeCheck(asShown(current), turnRecordBlock ? [...crit, turnRecordBlock.trim()] : crit, toolJudgeRefs);
        artifactProbeStatus = resolveQaVerdictStatus(verdict);
        return verdict;
      } catch (err) {
        artifactProbeStatus = "error";
        log.debug({ err, sessionId: session.id }, "qa tool judge failed — falling back to prose verdict");
      }
    }
    // QA-305: unresolved MATERIAL evidence conflicts are verification work the
    // verdict must respect — an answer asserting one disputed value as settled
    // fact cannot pass while the dispute is open.
    let disputedEvidenceBlock = "";
    if (getConfig().mission.evidence !== "off") {
      try {
        const conflicts = (await sweepEvidenceConflicts(deriveSharedSessionId(session.id)))
          .filter((result) => result.outcome === "material");
        if (conflicts.length > 0) {
          disputedEvidenceBlock = "\nDISPUTED EVIDENCE — these subjects carry unresolved conflicting values from different sources:\n"
            + conflicts.map((conflict) => conflict.outcome === "material"
              ? `- ${conflict.subject}: ${conflict.claims.map((claim) => `"${claim.value.slice(0, 80)}"`).join(" vs ")}`
              : "").filter(Boolean).join("\n")
            + "\nAn answer stating any of these disputed values as settled fact WITHOUT acknowledging the conflict FAILS.";
        }
      } catch { /* evidence sweep is best-effort */ }
    }
    // orchestration.qaVerdictSeesSources: what this turn's tools returned, after the answer, so the
    // evidence the PASS line asks for is in front of the reviewer ("" when off, or nothing fits).
    // With them the findings the answer's writer was given: they are its source as much as the results.
    // Those of earlier turns are named as such where the user asks for another value (QA_EARLIER_LABEL).
    let sourceBlock = "";
    if (effectiveOrchestration().qaVerdictSeesSources === true) {
      const findings = await sharedFindingsByTurn(session.id);
      sourceBlock = formatQaSourceBlock(session.getHistory(), {
        userWords: typedByPerson(turnUserWords),
        sharedFindings: findings.thisTurn,
        earlierFindings: findings.earlier,
        // A rewrite can use the number for something else: only where the text is still the one checked.
        recomputedFigures: recomputedFigures.filter((figure) => standsIn(current, figure)),
      });
    }
    const input: ProseVerdictInput = { disputedEvidenceBlock, turnRecordBlock, sourceBlock };
    lastProseVerdict = input;
    return proseVerdict(current, crit, input);
  };

  // orchestration.qaContest: the answer's side disputes a failing verdict with quotes from what the
  // reviewer read, and the reviewer looks again (qa-delivery-loop.ts QaDeliveryDeps.contest). The
  // contest runs on the provider that wrote the answer; the second look on the verdict's.
  const contest = effectiveOrchestration().qaContest === true
    ? async (current: string, flaws: string, crit: string[]): Promise<QaContestResult> => {
      const judged = lastProseVerdict;
      if (!judged?.sourceBlock) return { outcome: "no_source" };
      if (signal.aborted) return { outcome: "no_reply" };
      const abort = new AbortController();
      const stopFollowing = followSteeringInterrupt(abort);
      let reply: string;
      try {
        const resp = await timedQaModelCall(() => runWithCallAttribution({ callSite: "qa", agentName: "qa_contest" }, () =>
          provider.complete([
            { role: "system", content: QA_CONTEST_SYSTEM_PROMPT },
            { role: "user", content: buildQaContestInstruction({ answer: asShown(current), flaws, sourceBlock: judged.sourceBlock }) },
          ], [], abort.signal, qaVerdictCallOptions())));
        reply = resp.content ?? "";
      } finally {
        stopFollowing();
        abort.abort();
      }
      const { quotes, conceded } = parseQaContestReply(reply);
      if (quotes.length === 0) return { outcome: conceded ? "conceded" : "no_reply" };
      // Only what the reviewer could read: the answer and the source, without the source's instructions.
      const located = locateQaContestQuotes(quotes, { answer: asShown(current), source: quotableQaSource(judged.sourceBlock) });
      if (!located) return { outcome: "unquotable" };
      if (signal.aborted) return { outcome: "no_reply" };
      const verdict = await proseVerdict(current, crit, judged, buildQaContestBlock(flaws, located));
      if (verdict.noVerdict) return { outcome: "no_reply" };
      return { outcome: verdict.pass ? "withdrawn" : "upheld", verdict };
    }
    : undefined;

  // Set when the answer was too long to hand a rewrite whole (answerFitsRepair), so the audit row
  // says why the repair did not run.
  let repairSkipped: "answer_exceeds_repair_budget" | undefined;
  const improve = async (current: string, flaws: string): Promise<string | null> => {
    if (signal.aborted) return null;
    const instruction = buildQaImproveInstruction(current, flaws);
    if (!instruction) {
      repairSkipped = "answer_exceeds_repair_budget";
      return null;
    }
    // forceSynthesis labels the call "synthesis"; the agent name says which rewrite it was.
    const improved = await timedQaModelCall(() => runWithCallAttribution({ agentName: "qa_improve" }, () =>
      forceSynthesis(session, provider, signal, instruction)));
    if (!improved) return null;
    const candidate = sanitizeUserFacingAssistantResponse(improved, 0);
    // Reject a catastrophic shrink (the improver collapsed the answer to a stub).
    if (candidate.trim().length < Math.min(200, Math.floor(current.trim().length * 0.5))) return null;
    if (repairInventsFigures(session, current, candidate, "qa_improve")) return null;
    return candidate;
  };

  const result = await runQaDeliveryLoop(answer, criteria, {
    check,
    improve,
    maxRounds,
    requireEvidence: effectiveRequireEvidence,
    strict: effectiveOrchestration().qaStrictVerdicts,
    shipOnlyConfirmedRepairs: effectiveOrchestration().qaShipUnconfirmedRepairs !== true,
    plannedWorkNotRun,
    ...(escalate ? { escalate } : {}),
    ...(contest ? { contest } : {}),
  });

  // QA-305 answer map: which ledger claims does the shipped answer actually
  // rest on? Matched claim ids become replayable receipts in the audit trail.
  if (getConfig().mission.evidence !== "off") {
    try {
      const claims = await listEvidenceClaims(deriveSharedSessionId(session.id));
      if (claims.length > 0) {
        const answerNorm = result.answer.toLowerCase();
        const matched = claims.filter((claim) =>
          (claim.valueNorm.length >= 8 && answerNorm.includes(claim.valueNorm.slice(0, 60)))
          || answerNorm.includes(claim.canonicalSubject));
        if (matched.length > 0) {
          logAudit("answer_evidence_map", {
            matchedClaims: matched.slice(0, 20).map((claim) => ({
              claimId: claim.claimId,
              subject: claim.canonicalSubject,
              validationState: claim.validationState,
              ...(claim.sourceUrl ? { sourceUrl: claim.sourceUrl } : {}),
            })),
            totalClaims: claims.length,
            disputedAsserted: matched.filter((claim) => claim.validationState === "disputed").length,
          }, { sessionId: session.id, severity: "info" });
        }
      }
    } catch { /* the map is observational */ }
  }
  const skippedRepair = repairSkipped ?? result.repairSkipped;
  return {
    answer: result.answer,
    changed: result.answer.trim() !== answer.trim(),
    rounds: result.rounds,
    passed: result.passed,
    status: result.status,
    ...(result.evidence ? { evidence: result.evidence.slice(0, 500) } : {}),
    artifactProbeStatus,
    artifactProbeCount,
    escalated: result.escalated,
    unverified: result.unverified,
    ...(result.noVerdict ? { noVerdict: true } : {}),
    ...(result.flaws ? { flaws: result.flaws } : {}),
    ...(skippedRepair ? { repairSkipped: skippedRepair } : {}),
    ...(result.repairWithheld ? { repairWithheld: true } : {}),
    ...(result.shippedFlaws ? { shippedFlaws: result.shippedFlaws } : {}),
    ...(result.contests ? { contests: result.contests } : {}),
  };
}

/**
 * Deliverable self-consistency gate — the plan-less complement to runQaDeliveryGate. Reuses
 * the same bounded check→improve loop, but the CHECK audits the answer for internal
 * contradictions (its own figures/arithmetic) + contradictions of what the user explicitly
 * stated, and the REPAIR fixes only those. See deliverable-consistency.ts (audit 17f53ed0).
 * Fails open throughout.
 */
async function runDeliverableConsistencyGate(
  session: AgentSession,
  provider: ChatProvider,
  signal: AbortSignal,
  answer: string,
  userStatements: string,
  maxRounds: number,
): Promise<{ answer: string; changed: boolean; rounds: number; passed: boolean; status: QaVerdictStatus; noVerdict?: boolean; flaws?: string[]; shippedFlaws?: string; repairSkipped?: "answer_exceeds_repair_budget" }> {
  const verdictProvider = getChatProviderForTier("synthesis") ?? provider;

  const check = async (current: string): Promise<QaVerdict> => {
    if (signal.aborted) return { pass: true, noVerdict: true }; // fail open on abort — nobody judged it
    const messages = buildDeliverableConsistencyCheckMessages(current, userStatements);
    const abort = new AbortController();
    const stopFollowing = followSteeringInterrupt(abort);
    try {
      // The same one-line PASS / FAIL: … verdict as the delivery gate's, so the same controls.
      const resp = await timedQaModelCall(() => runWithCallAttribution({ callSite: "qa", agentName: "consistency_verdict" }, () =>
        verdictProvider.complete(messages, [], abort.signal, qaVerdictCallOptions())));
      return parseQaVerdict(resp.content ?? "");
    } finally {
      stopFollowing();
      abort.abort();
    }
  };

  let repairSkipped: "answer_exceeds_repair_budget" | undefined;
  const improve = async (current: string, flaws: string): Promise<string | null> => {
    if (signal.aborted) return null;
    const instruction = buildDeliverableConsistencyRepairInstruction(current, flaws);
    if (!instruction) {
      repairSkipped = "answer_exceeds_repair_budget";
      return null;
    }
    const improved = await timedQaModelCall(() => runWithCallAttribution({ agentName: "consistency_repair" }, () =>
      forceSynthesis(session, provider, signal, instruction)));
    if (!improved) return null;
    const candidate = sanitizeUserFacingAssistantResponse(improved, 0);
    // Reject a catastrophic shrink (the fixer collapsed the answer to a stub).
    if (candidate.trim().length < Math.min(200, Math.floor(current.trim().length * 0.5))) return null;
    if (repairInventsFigures(session, current, candidate, "consistency_repair")) return null;
    return candidate;
  };

  const result = await runQaDeliveryLoop(answer, [DELIVERABLE_CONSISTENCY_CRITERION], {
    check: (a) => check(a),
    improve,
    maxRounds,
  });
  return {
    answer: result.answer,
    changed: result.answer.trim() !== answer.trim(),
    rounds: result.rounds,
    passed: result.passed,
    // This gate asks for a bare "PASS" (deliverable-consistency.ts), which the shared parser reads
    // as unverified for want of evidence, so every genuine pass was logged status "unverified" and
    // a reader counting "pass" saw none (review of the thinking-off verdicts, D1).
    status: result.passed && !result.noVerdict ? "pass" : result.status,
    ...(result.noVerdict ? { noVerdict: true } : {}),
    ...(result.flaws ? { flaws: result.flaws } : {}),
    ...(result.shippedFlaws ? { shippedFlaws: result.shippedFlaws } : {}),
    ...(repairSkipped ? { repairSkipped } : {}),
  };
}

// blocked() — the early-exit TurnOutput builder — moved to ./turn-prepare.ts with
// the prepare-phases that also use it (god-file seam). Imported above; the main
// loop calls it exactly as before.

/**
 * Walk backward through session history and extract completed/partial swarm
 * tasks from the most recent assistant message that has persisted swarm state.
 *
 * These are seeded into the new turn's swarmState.tasks so that, on a retry,
 * sub-agents see prior research and skip re-running identical tasks instead of
 * doing all the work from scratch.
 *
 * Only `completed` and `partial` tasks are carried forward. `failed`, `running`,
 * `pending`, and `blocked` tasks are dropped so they can be re-attempted cleanly.
 *
 * After a turn that used a tool a person has to approve (asked for or approved beforehand: `sql_query`
 * is one, too, and then costs a second look), the tasks are carried without their signatures, so none answers for a new one (tools/sub-agent.ts findReusableSwarmTask, which reads the
 * start of a task alone). What was sent or declined then is no result of today's request: "send it"
 * asked again, or with a changed text, was answered with the "Sent" of the time before.
 */
function loadPreviousTurnSwarmTasks(history: readonly SessionHistoryMessage[]): SwarmState["tasks"] {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]!;
    if (msg.role !== "assistant") continue;
    const raw = msg.metadata?.["swarmState"];
    if (!raw || typeof raw !== "object") continue;
    const prev = raw as SwarmState;
    if (!prev.tasks) continue;
    const carried: SwarmState["tasks"] = {};
    for (const [id, task] of Object.entries(prev.tasks)) {
      if (task.status === "completed" || task.status === "partial") {
        carried[id] = task;
      }
    }
    // Only return if there is something worth carrying forward
    if (Object.keys(carried).length === 0) continue;
    const acted = Object.values(prev.tasks).some((task) => task.attempts?.some((attempt) => attempt.toolNames?.some(requiresApproval)));
    if (acted) for (const [id, task] of Object.entries(carried)) carried[id] = { ...task, signature: undefined };
    return carried;
  }
  return {};
}

function buildPersistableSwarmTaskDelta(
  currentTasks: SwarmState["tasks"],
  carriedTasks: SwarmState["tasks"],
): SwarmState["tasks"] {
  const delta: SwarmState["tasks"] = {};

  for (const [taskId, task] of Object.entries(currentTasks)) {
    const carriedTask = carriedTasks[taskId];
    if (!carriedTask) {
      delta[taskId] = task;
      continue;
    }

    const carriedAttempts = carriedTask.attempts ?? [];
    const currentAttempts = task.attempts ?? [];
    const nextAttempts = currentAttempts.slice(carriedAttempts.length);
    const carriedOutput = typeof carriedTask.output === "string" ? carriedTask.output : "";
    const currentOutput = typeof task.output === "string" ? task.output : "";
    const carriedError = typeof carriedTask.error === "string" ? carriedTask.error : "";
    const currentError = typeof task.error === "string" ? task.error : "";
    const outputChanged = currentOutput !== carriedOutput;
    const errorChanged = currentError !== carriedError;
    const statusChanged = task.status !== carriedTask.status;

    if (nextAttempts.length === 0 && !outputChanged && !errorChanged && !statusChanged) {
      continue;
    }

    delta[taskId] = {
      ...task,
      attempts: nextAttempts,
      output: outputChanged ? task.output : undefined,
      error: errorChanged ? task.error : undefined,
    };
  }

  return delta;
}

function selectPersistableSwarmState(
  swarmState: SwarmState | undefined,
  carriedTasks: SwarmState["tasks"],
  carriedTaskFingerprint: string,
  usedSwarmTools: boolean,
): SwarmState | undefined {
  if (!swarmState) return undefined;
  const currentTasks = swarmState.tasks ?? {};
  if (Object.keys(currentTasks).length === 0) return undefined;
  const persistableTasks = buildPersistableSwarmTaskDelta(currentTasks, carriedTasks);
  if (Object.keys(persistableTasks).length === 0) {
    return undefined;
  }
  if (!usedSwarmTools && stableSerialize(currentTasks) === carriedTaskFingerprint) {
    return undefined;
  }
  return {
    ...swarmState,
    tasks: persistableTasks,
  };
}

function persistAssistantTurnState(session: AgentSession, content: string, swarmState?: SwarmState): void {
  // Pull all artifacts produced during the current turn (since the last user
  // message) onto the final assistant message. The frontend already extracts
  // artifacts from each tool call's metadata on the iteration messages, but
  // (a) those intermediate messages can be pruned by history trimming over
  // long sessions, and (b) the final synthesis message is the durable
  // "here's what I made for you" surface — having attachments live there
  // keeps the artifact list reachable as long as the message itself exists.
  const attachments = collectTurnAttachments(session);
  const metadata: Record<string, unknown> = {};
  if (swarmState) metadata["swarmState"] = structuredClone(swarmState);
  if (attachments.length > 0) metadata["attachments"] = attachments;
  // Save the answer with any mis-copied artifact path already repaired, BEFORE adding it: adding
  // can trim history. runTurnImpl returns and audits this same repair.
  const repair = repairFinalAnswerArtifactPaths(session, content);
  lastFinalAnswerRepair.set(session, { input: content, repair });
  const saved = repair.text;

  if (Object.keys(metadata).length > 0) {
    session.addMessage({ role: "assistant", content: saved, metadata });
    return;
  }
  session.addMessage({ role: "assistant", content: saved });
}

/**
 * Puts file paths the model mis-copied into a final answer back to the paths this session's tools
 * recorded (artifact-path-repair.ts has the rules). The saved answer is repaired here and the
 * returned one reuses that result (takeFinalAnswerRepair), so the two come out identical.
 */
const lastFinalAnswerRepair = new WeakMap<AgentSession, { input: string; repair: { text: string; repairs: ArtifactPathRepair[] } }>();

/** The repair made when the answer was saved, when it was this text; otherwise a fresh one. */
function takeFinalAnswerRepair(session: AgentSession, text: string): { text: string; repairs: ArtifactPathRepair[] } {
  const saved = lastFinalAnswerRepair.get(session);
  lastFinalAnswerRepair.delete(session);
  return saved && saved.input === text ? saved.repair : repairFinalAnswerArtifactPaths(session, text);
}

function repairFinalAnswerArtifactPaths(session: AgentSession, text: string): { text: string; repairs: ArtifactPathRepair[] } {
  if (typeof text !== "string" || !text) return { text, repairs: [] };
  const knownPaths = collectSessionArtifactPaths(session.getHistory());
  return repairArtifactPathReferences(text, knownPaths, workspaceFileExists(session.getWorkspacePath()));
}

/**
 * Walk the current turn's tool-role messages (since the last user message) and
 * extract every artifact reference into a normalized `SessionTranscriptAttachment`
 * list. Recurses into nested `artifacts[]` arrays (the shape used by
 * `delegate_to_agent` to bubble sub-agent artifacts back up). Dedupes by the
 * fields that the transcript builder also uses, so the final-message
 * attachments don't get duplicated when a single artifact bubbles through
 * multiple delegation hops.
 */
/**
 * Best-available delivery when the gateway turn watchdog fires (audit b6f8336e,
 * 0dc158ad turn 2): the hard turn timeout aborts the runtime mid-flight, so the
 * normal synthesis never runs and the gateway used to ship `status:error` with no
 * text — the user saw an empty bubble. This recovers something useful from the
 * session so the turn NEVER dead-ends into silence (the documented never-empty
 * invariant the watchdog path bypassed):
 *   - any assistant text already produced THIS turn → relay it with a stopped note;
 *   - else → an honest notice that the turn hit its time budget (most often a slow
 *     build/research step that needs more than the current effort tier allows),
 *     listing any partial artifact saved, plus the actionable retry hint.
 * Pure + synchronous so the watchdog can call it without awaiting anything.
 */
export function buildTimeoutDeliveryMessage(
  session: AgentSession,
  opts: { effortTier?: string; timeoutMs: number },
): { response: string; recoveredAssistantText: boolean } {
  const history = session.getHistory() as ReadonlyArray<{ role: string; content?: string | null }>;
  const lastUserIdx = currentTurnStartIndex(history);
  // Substantial assistant text produced AFTER this turn's opening user message.
  let turnAssistantText = "";
  for (let i = history.length - 1; i > lastUserIdx; i -= 1) {
    const m = history[i]!;
    if (m.role === "assistant" && typeof m.content === "string" && m.content.trim().length > 80) {
      turnAssistantText = m.content.trim();
      break;
    }
  }
  const artifacts = collectTurnArtifactAttachments(session);
  const seconds = Math.round(opts.timeoutMs / 1000);
  const budget = seconds >= 120 ? `${Math.round(seconds / 60)} min` : `${seconds}s`;
  const tierNote = opts.effortTier && opts.effortTier !== "medium" ? ` (effort: ${opts.effortTier})` : "";

  if (turnAssistantText) {
    return {
      response: `${turnAssistantText}\n\n> ⏱️ This turn was stopped at its ${budget} time budget${tierNote} before it could fully finish — the answer above is the best result gathered so far. Re-send with a higher effort tier or a longer \`--timeout\` for the complete version.`,
      recoveredAssistantText: true,
    };
  }

  const lines = [
    `⏱️ This turn hit its ${budget} time budget${tierNote} before producing a final answer — usually a build or research step that needs more time than this effort tier allows. Nothing was lost.`,
  ];
  if (artifacts.length > 0) {
    lines.push("", "A partial deliverable was saved this turn:");
    for (const a of artifacts) {
      lines.push(`- ${String(a["relativePath"] ?? a["filename"] ?? "artifact")}`);
    }
  }
  lines.push("", "To get the full result, re-send the request with a higher effort tier (e.g. medium or high) or a longer `--timeout`.");
  return { response: lines.join("\n"), recoveredAssistantText: false };
}

/**
 * A partial deliverable from THIS turn that the one bounded corrective build should
 * FINISH in place (read + append/edit) instead of regenerating — the user's "if files
 * are produced we can finish unfinished files … not regenerate the whole file" path.
 * `truncationProbe` returns a human reason when the file at the given workspace-relative
 * path genuinely looks cut off mid-document, else null (the runtime passes the fs-backed
 * artifactFileLooksTruncated; tests pass a stub). Keys off file-incompleteness, not the
 * deliverable's topic: a complete-but-wrong file probes null → caller does a fresh build.
 */
export interface CorrectiveResumeTarget {
  relativePath: string;
  filename: string;
  truncationReason: string;
}
export function selectCorrectiveResumeTarget(
  attachments: Array<Record<string, unknown>>,
  truncationProbe: (relativePath: string) => string | null,
): CorrectiveResumeTarget | null {
  for (const a of attachments) {
    if (a["isDirectory"] === true) continue;
    const relativePath = typeof a["relativePath"] === "string" ? a["relativePath"].trim() : "";
    if (!relativePath) continue; // external-URL-only artifacts have no local file to resume
    const reason = truncationProbe(relativePath);
    if (reason) {
      const filename = typeof a["filename"] === "string" && a["filename"] ? a["filename"].trim() : relativePath;
      return { relativePath, filename, truncationReason: reason };
    }
  }
  return null;
}

/** The files this turn's tools made. What an agent saw of its browser is none (artifact-metadata.ts isScreenshot). */
export function collectTurnArtifactAttachments(session: AgentSession): Array<Record<string, unknown>> {
  return collectTurnAttachments(session).filter((attachment) => !isScreenshot(attachment));
}

/** What the turn's answer shows: the files made and the pictures of the browser. */
export function collectTurnAttachments(session: AgentSession): Array<Record<string, unknown>> {
  const history = session.getHistory();
  const attachments: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();

  type RawMessage = { role: string; metadata?: Record<string, unknown> };
  // Walk backwards from the end until we hit the user message that opened
  // this turn. We only want artifacts from THIS turn — not from previously
  // persisted assistant turns.
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i] as unknown as RawMessage;
    if (startsTurn(msg)) break;
    if (msg.role !== "tool") continue;
    if (!msg.metadata || typeof msg.metadata !== "object") continue;
    extractArtifactsFromMetadata(msg.metadata, attachments, seen);
  }
  return attachments;
}

/**
 * Recognise the "model is dumping a giant artifact inline as a chat code
 * block" failure mode. Observed live: orchestrator falls back to writing the
 * full HTML in chat when a delegated content_writer fails to call write_file,
 * the response hits the token cap mid-document, and the length-continuation
 * loop stitches it back together — eventually a 50 KB cut-off chat reply
 * with no artifact persisted anywhere.
 *
 * Heuristic: a single ```html / ```javascript / ```css / ```vue fence with
 * a body larger than INLINE_ARTIFACT_FENCE_BYTES, OR the unclosed-fence
 * shape that happens when the cap fires mid-block. Plain prose, even very
 * long, isn't flagged; tutorial answers with multiple small snippets aren't
 * flagged.
 */
const INLINE_ARTIFACT_FENCE_BYTES = 5000;
const INLINE_ARTIFACT_LANGS = ["html", "javascript", "js", "ts", "tsx", "jsx", "css", "vue", "svelte", "xml"];

export function looksLikeRunawayInlineArtifact(content: string): boolean {
  if (content.length < INLINE_ARTIFACT_FENCE_BYTES) return false;
  const fenceRe = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)(?:```|$)/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(content)) !== null) {
    const lang = (match[1] ?? "").toLowerCase();
    const body = match[2] ?? "";
    if (!INLINE_ARTIFACT_LANGS.includes(lang)) continue;
    if (body.length >= INLINE_ARTIFACT_FENCE_BYTES) return true;
    // Cap fired mid-fence → the regex's `|$` branch matched; the body
    // length reflects everything from the opener to EOF, so the size
    // check above already covers it. No extra logic needed.
  }
  return false;
}

async function continueLengthLimitedResponse(
  provider: ChatProvider,
  baseMessages: readonly LLMMessage[],
  initialResponse: LLMResponse,
  signal: AbortSignal,
  onChunk?: (text: string) => void,
): Promise<{ response: LLMResponse; additionalCalls: number; additionalTimeMs: number; runawayInlineArtifact: boolean }> {
  let response: LLMResponse = { ...initialResponse, tool_calls: [...initialResponse.tool_calls] };
  let additionalCalls = 0;
  let additionalTimeMs = 0;
  let runawayInlineArtifact = false;

  for (let attempt = 0; attempt < MAX_LENGTH_CONTINUATION_ATTEMPTS; attempt += 1) {
    if (response.finishReason !== "length" || response.tool_calls.length > 0 || signal.aborted) {
      break;
    }

    const partialContent = response.content ?? "";
    if (!partialContent.trim()) {
      break;
    }

    // If the partial already looks like a runaway inline-artifact dump,
    // stop stitching. Continuing would just append more lines of the same
    // truncated HTML; the user is better served by a visible failure than
    // a 50 KB cut-off chat reply that pretends to be a working app.
    if (looksLikeRunawayInlineArtifact(partialContent)) {
      runawayInlineArtifact = true;
      break;
    }

    const continuationMessages: LLMMessage[] = [
      ...baseMessages,
      { role: "assistant", content: partialContent },
      {
        role: "user",
        content: [
          "Continue your previous response exactly where it stopped.",
          "Return only the next continuation chunk.",
          "Do not restart the answer, do not repeat earlier lines, do not add a new introduction, and do not call tools.",
        ].join(" "),
      },
    ];

    const continuationStartedAt = Date.now();
    const continuationResponse = await collectStream(provider.stream(continuationMessages, [], signal), onChunk);
    additionalCalls += 1;
    additionalTimeMs += Date.now() - continuationStartedAt;

    response = {
      content: appendNonDuplicatedContinuation(partialContent, continuationResponse.content ?? ""),
      tool_calls: continuationResponse.tool_calls,
      usage: {
        promptTokens: response.usage.promptTokens + continuationResponse.usage.promptTokens,
        completionTokens: response.usage.completionTokens + continuationResponse.usage.completionTokens,
        totalTokens: response.usage.totalTokens + continuationResponse.usage.totalTokens,
      },
      finishReason: continuationResponse.finishReason,
    };
  }

  return { response, additionalCalls, additionalTimeMs, runawayInlineArtifact };
}

/**
 * Consume a streaming LLM generator into a complete LLMResponse.
 * Optionally defers text until the response is known not to contain tool calls, and with
 * `discardTextWithoutToolCall` never sends it: the caller replaces a response that calls nothing.
 */
export async function collectStream(
  generator: AsyncGenerator<StreamChunk>,
  onChunk?: (text: string) => void,
  options: { deferTextUntilToolDecision?: boolean; discardTextWithoutToolCall?: boolean; onReasoning?: (text: string) => void } = {},
): Promise<LLMResponse> {
  let content = "";
  let reasoning = "";
  const toolCallBuffers = new Map<string, { id: string; name: string; args: string }>();
  let finishReason = "stop";
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let sawToolCall = false;

  // WHAT WAS ALREADY PRODUCED SURVIVES THE CUT.
  //
  // This loop had no catch, so any throw from the provider discarded every character
  // accumulated above it. That is the orchestrator's whole answer path: completeViaStream
  // owns the partial-result salvage and the sub-agents get it, while the orchestrator calls
  // provider.stream() through here and got none of it. Session 40dbcb5f is what that costs
  // the user — one call ran nineteen minutes, the runtime was holding reasoning and prose
  // when it ended, and the turn delivered nothing at all.
  //
  // Salvage is unconditional and the throw is NOT swallowed: a cut still fails the turn, and
  // the caller still classifies on the error's identity (a DeadlineAbort resynthesizes, an
  // operator cancel propagates, a ReasoningBurnAbort is the provider's own verdict). The only
  // thing that changes is that the partial reaches the caller instead of the floor, marked
  // `incomplete` so nothing downstream can mistake a guillotined answer for a finished one.
  const salvage = (): LLMResponse => {
    const tool_calls_partial = [...toolCallBuffers.values()].map((buf) => ({
      id: buf.id,
      name: buf.name,
      arguments: (buf.args.trim() ? salvageToolCallArguments(buf.args) : {}) ?? {},
    }));
    return {
      content: content || null,
      ...(reasoning ? { reasoning } : {}),
      // A half-streamed tool call cannot be dispatched — its arguments may be truncated
      // mid-JSON — so a cut yields the TEXT it produced and drops the incomplete calls.
      tool_calls: tool_calls_partial.filter((t) => t.name && Object.keys(t.arguments).length > 0),
      usage,
      finishReason: "incomplete",
    };
  };

  try {
    for await (const chunk of generator) {
      if (chunk.type === "reasoning_delta" && chunk.content) {
        reasoning += chunk.content;
        // Reasoning always streams live — it precedes the answer and the UI
        // collapses it once the first answer token arrives.
        options.onReasoning?.(chunk.content);
      } else if (chunk.type === "text_delta" && chunk.content) {
        content += chunk.content;
        if (!options.deferTextUntilToolDecision) {
          onChunk?.(chunk.content);
        }
      } else if (chunk.type === "tool_call_start" && chunk.toolCallId && chunk.toolName) {
        sawToolCall = true;
        toolCallBuffers.set(chunk.toolCallId, { id: chunk.toolCallId, name: chunk.toolName, args: "" });
      } else if (chunk.type === "tool_call_delta" && chunk.toolCallId && chunk.argumentsDelta) {
        const buf = toolCallBuffers.get(chunk.toolCallId);
        if (buf) buf.args += chunk.argumentsDelta;
      } else if (chunk.type === "done") {
        if (chunk.finishReason) finishReason = chunk.finishReason;
        if (chunk.usage) usage = chunk.usage;
      }
    }
  } catch (err) {
    const partial = salvage();
    if ((partial.content?.length ?? 0) > 0 || (partial.reasoning?.length ?? 0) > 0) {
      log.warn(
        {
          contentChars: partial.content?.length ?? 0,
          reasoningChars: partial.reasoning?.length ?? 0,
          err: err instanceof Error ? err.message : String(err),
        },
        "Stream ended early — salvaging the partial the orchestrator had already produced",
      );
    }
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { partialResponse: partial });
  }

  const tool_calls = [...toolCallBuffers.values()].map(buf => ({
    id: buf.id,
    name: buf.name,
    // Mirror the lmstudio streaming parser: an empty argument body is a
    // no-argument call (→ {}), not a parse error; salvage malformed-but-
    // recoverable JSON before falling back to the _parse_error sentinel.
    arguments: (() => {
      if (!buf.args.trim()) return {} as Record<string, unknown>;
      const salvaged = salvageToolCallArguments(buf.args);
      if (salvaged) return salvaged;
      return { _parse_error: true, _raw: buf.args } as Record<string, unknown>;
    })(),
  }));

  if (options.deferTextUntilToolDecision && !options.discardTextWithoutToolCall && onChunk && !sawToolCall && content) {
    onChunk(content);
  }

  return { content: content || null, ...(reasoning ? { reasoning } : {}), tool_calls, usage, finishReason };
}
