// The terminal response-guard run of the no-tool-calls turn pipeline, extracted verbatim
// from runTurnImpl (runtime.ts) into a module function driven by an explicit context
// object. This is the span that takes the model's `rawResponse` plus this turn's state
// and produces the final, user-facing `finalResponse`: it finalizes the raw draft, runs
// the general + source-sensitive shared-facts backstops, the unverified-source caveat,
// the (already-extracted) citation-honesty guard, the false-completion guard, risk-gated
// QA, the QA-delivery loop, the deliverable-consistency gate, the completion QA gate,
// output redaction, the zero-work fabrication guard, and the last-line honesty banner.
//
// This file deliberately does NOT import from runtime.js. Every runtime-private dependency
// — the finalizer, forceSynthesis, collectTurnArtifactAttachments, the two QA gates, and
// the two bounded corrective closures — is supplied as a callback on TerminalGuardContext.
// Late-bound / mutable enclosing state (the shared qaCorrectiveBuildUsed latch, the per-turn
// delegation counter, and the mutated guardrailEvents array) is read/written through
// getter / mutation callbacks and a shared array reference, so the moved body observes and
// mutates live turn state exactly as the original inline span did. Pure helpers are imported
// straight from their sibling modules (never through runtime.js), so the audit events,
// severities, conditions, and ordering are byte-identical to the inline original.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { logAudit } from "../audit/logger.js";
import { currentRequestContext } from "../runtime/request-context.js";
import { findUnfilledStubFiles, findBrokenBuiltPageFiles, type ArtifactScanScope } from "./sub-agent.js";
import { MIN_SUBSTANTIVE_REPLY_CHARS, type CorrectiveBuildOptions } from "./turn-corrective.js";
import { besideStage, shortestAnswer } from "./stage.js";
import { getConfig } from "../config/loader.js";
import { effectiveOrchestration } from "../runtime/effort-context.js";
import { linkedComputersNamed } from "../tools/linked-computers.js";
import { type ToolContext } from "../tools/registry.js";
import { executeVisibleTool, type ToolStepSink } from "./visible-tool.js";
import { scanOutput } from "../guardrails/output.js";
import { requiresApproval } from "../guardrails/tool-tiers.js";
import type { ChatProvider } from "../providers/lmstudio.js";
import type { AgentSession } from "./session.js";
import type { DeliverableIntent } from "./deliverable-intent.js";
import { filesSaid, turnToolFailureLines, unwrittenFilesBanner, unwrittenFilesBeside, unwrittenFilesClaimed } from "./unwritten-file-claims.js";
import type { DynamicTurnGuidance } from "./intent-classifier.js";
import { timedPhase } from "./turn-metrics.js";
import {
  runArtifactVerificationGate,
  buildFailureCaveat,
  buildUnverifiableCaveat,
} from "./artifact-verification-gate.js";
import type { TurnQualitySignals } from "./turn-scorecard.js";
import { loadTurnPlan, classifyTurnRisk } from "./turn-plan.js";
import {
  shouldCheckDeliverableConsistency,
  collectUserStatements,
} from "./deliverable-consistency.js";
import { looksEvidenceAnchored } from "./evidence-anchoring.js";
import {
  claimsArtifactWrittenButUnproduced,
  looksLikeFabricatedToolDeliveryLink,
  looksLikeInlinedAppDocument,
} from "./deliverable-intent.js";
import { collectSessionArtifactPaths, namesFileWrittenSince, workspaceFileExists } from "./artifact-path-repair.js";
import { filesWrittenIn } from "./artifact-writers.js";
import {
  looksLikeRegurgitatedPriorAnswer,
  looksLikeOrchestrationOnlyEvidence,
  stripPresentationFormatting,
} from "./runtime-utils.js";
import { sanitizeUserFacingAssistantResponse } from "./response-finalization.js";
import { isExecutionChatterOnly } from "./sanitize-response.js";
import { looksLikeRawSharedFactsDump, stripDelegateRelayFrame } from "./runtime-evidence-dump.js";
import {
  looksLikeTransparentIncompleteReport,
  looksLikeUnsourcedSpecificClaims,
  notedBeside,
  prependUnverifiedSourceCaveat,
  prependUnverifiedQaCaveat,
  prependPlanStepsNotRunCaveat,
  prependQaFailedCaveat,
} from "./citation-honesty.js";
import { applyCitationHonestyGuard } from "./turn-terminal-guards.js";
import type { TurnElsewhere } from "./work-elsewhere.js";
import { isHonestAnswer, saysItItself } from "./honest-answer-judge.js";
import { findRecentDelegateEvidence } from "./interrupted-delegation-evidence.js";
import { IN_REPLY_LANGUAGE, localizedFixedText } from "./reply-language.js";
import { buildCriteriaVerifyInstruction, currentAnswerBlock, qaFlawsForAudit, QA_ACTION_HONESTY_RULE } from "./qa-delivery-loop.js";
import {
  hasRecentSourceSensitivePartialDelegation,
} from "./source-sensitive-enforcement.js";
import {
  getSharedFactsEvidenceForFinalSynthesis,
  formatRecoveryEvidenceForFinalUser,
  formatSourceSensitiveEvidenceBackstop,
  answerNeedsEvidenceAnchoringRepair,
  synthesizeSourceSensitiveEvidenceBackstop,
  sharedFindingsByTurn,
  writeCaption,
  looksLikeWeakRecoveryEvidence,
  chooseBetterRecoveryEvidence,
} from "./evidence-recovery.js";

/** Structural result shape of runQaDeliveryGate (declared locally to avoid a runtime.js import). */
interface QaDeliveryGateResult {
  answer: string;
  changed: boolean;
  rounds: number;
  passed: boolean;
  status: "pass" | "fail" | "unverified";
  evidence?: string;
  artifactProbeStatus: "not_requested" | "not_applicable" | "pass" | "fail" | "unverified" | "error";
  artifactProbeCount: number;
  escalated: boolean;
  unverified: boolean;
  /** The reviewer returned no verdict (empty/unparseable reply or a thrown check). */
  noVerdict?: boolean;
  /** What each failing verdict named, in round order. */
  flaws?: string[];
  /** The repair did not run: the answer was too long to hand it whole (answerFitsRepair), or
   *  planned work did not run and no escalation could do it (QaDeliveryDeps.plannedWorkNotRun). */
  repairSkipped?: "answer_exceeds_repair_budget" | "plan_steps_not_run";
  /** A rewrite was made, no verdict passed it, and the original answer shipped. */
  repairWithheld?: boolean;
  /** What a failing verdict named about the very text that ships (no verdict passed it). */
  shippedFlaws?: string;
  /** What became of each contested verdict (orchestration.qaContest), in round order. */
  contests?: Array<"withdrawn" | "upheld" | "conceded" | "unquotable" | "no_source" | "no_reply">;
}

/** Structural result shape of runDeliverableConsistencyGate (declared locally). */
interface DeliverableConsistencyGateResult {
  answer: string;
  changed: boolean;
  rounds: number;
  passed: boolean;
  status: "pass" | "fail" | "unverified";
  noVerdict?: boolean;
  /** What each failing verdict named, in round order. */
  flaws?: string[];
  /** The repair did not run: the answer was too long to hand it whole (answerFitsRepair). */
  repairSkipped?: "answer_exceeds_repair_budget";
  /** What a failing verdict named about the very text that ships (no verdict passed it). */
  shippedFlaws?: string;
}

/**
 * Explicit dependency carrier for the terminal guard run. Read-only fields are stable for
 * the (no-tool-calls) tail of the turn; getter callbacks read live mutable / late-bound
 * turn state; the mutation callbacks and the shared guardrailEvents array write turn state
 * back through the same references the inline span used; the function callbacks are
 * runtime-private helpers / closures that cannot be imported here.
 */
export interface TerminalGuardContext {
  // --- read-only, stable for the tail of the turn ---
  readonly signal: AbortSignal;
  readonly session: AgentSession;
  readonly provider: ChatProvider;
  readonly userMessage: string;
  readonly toolContext: ToolContext;
  /** Where a call the guards make themselves is announced, so the page shows it as a step. */
  readonly toolSteps?: ToolStepSink;
  readonly deliverableIntent: DeliverableIntent;
  readonly initialDynamicGuidance: DynamicTurnGuidance | null;

  /** The finalized raw model draft entering this run (only .length is read, in audits). */
  readonly rawResponse: string;
  readonly iterationCount: number;
  readonly effectiveToolIterations: number;
  readonly terminalFinishReason: string;
  readonly toolCallsRequested: number;

  /**
   * True on the max-iterations backstop path, where `rawResponse` is a message
   * the runtime already CONSTRUCTED from gathered evidence (corrective build /
   * evidence-gathered fallback) rather than a raw model draft. That construction
   * IS the evidence recovery, so the synthesis from the shared facts below must not
   * run on it again — but every other check (whether it is honest about failed work,
   * citation honesty, the QA delivery gate, deliverable consistency, redaction, the
   * honesty banner) still applies. Default/undefined = normal path.
   */
  readonly skipDraftRecovery?: boolean;

  /**
   * When this turn began (wall clock). The disk evidence below — unfilled markers, a page that
   * does not run — lives in a `generated/` zone shared by every turn the deployment has ever
   * run, so without this the claim "THIS turn left an incomplete artifact" is really "some
   * turn, ever, did", and one never-cleaned page spends a corrective build on every
   * artifact-shaped turn from every user thereafter. Undefined falls back to the whole zone,
   * which is the old behaviour and is only right for a caller that means exactly that.
   */
  readonly turnStartedAtMs?: number;

  // --- turn-state signals, read-only within this run ---
  readonly currentTurnHasExecutableOrchestration: boolean;
  readonly forcedSynthesisFired: boolean;
  readonly consecutiveDelegationFailures: number;
  readonly turnToolCallCounts: Map<string, number>;
  readonly turnShareFindingCount: number;
  /** The page URLs this turn's knowledge-base reads returned to the model (knowledgeBaseSourceUrls). */
  readonly turnKnowledgeBaseSourceUrls: ReadonlySet<string>;
  readonly workflowRunCompletedThisTurn: boolean;
  readonly releasedWithoutResearchEvidence: boolean;
  readonly autoResearchAnswer: string | null;
  /** The up-front judge found the QUESTION source-sensitive (orchestration.upfrontSourceSensitiveClassifier). */
  readonly upfrontSourceSensitive?: boolean;

  // --- output guardrail scan result (precomputed on rawResponse, read back for redaction) ---
  readonly outputScan: ReturnType<typeof scanOutput>;

  // --- live reads of mutable / latched turn state ---
  getTurnDelegationCount: () => number;
  /** How many of them went to the calculator (agent/calculator.ts), whose runs bring no source along. */
  getTurnCalculatorDelegationCount?: () => number;
  getQaCorrectiveBuildUsed: () => boolean;
  /** Mutable terminal-quality facts consumed by the centralized turn scorecard. */
  scorecardSignals?: TurnQualitySignals;

  // --- per-turn delegation counter mutation (qaEscalate + corrective closures share it) ---
  incrementDelegationCount: () => void;

  // --- guardrail events array — appended to in place (mutated), mirroring the inline span ---
  guardrailEvents: Array<{ type: string; details: string }>;

  // --- runtime-private helpers / closures (passed as callbacks, never imported) ---
  finalizeUserFacingAssistantResponse: (
    rawResponse: string,
    toolIterations: number,
    session: AgentSession,
    provider: ChatProvider,
    signal: AbortSignal,
  ) => Promise<string>;
  forceSynthesis: (session: AgentSession, provider: ChatProvider, signal: AbortSignal, instruction: string) => Promise<string | null>;
  collectTurnArtifactAttachments: (session: AgentSession) => Array<Record<string, unknown>>;
  /** Whether the file that did not come up here is one to make here at all (agent/work-elsewhere.ts). */
  elsewhere: TurnElsewhere;
  runQaDeliveryGate: (
    session: AgentSession,
    provider: ChatProvider,
    signal: AbortSignal,
    answer: string,
    criteria: string[],
    maxRounds: number,
    escalate?: (current: string, flaws: string, crit: string[]) => Promise<string | null>,
    requireEvidence?: boolean,
    plannedWorkNotRun?: boolean,
  ) => Promise<QaDeliveryGateResult>;
  runDeliverableConsistencyGate: (
    session: AgentSession,
    provider: ChatProvider,
    signal: AbortSignal,
    answer: string,
    userStatements: string,
    maxRounds: number,
  ) => Promise<DeliverableConsistencyGateResult>;
  runCorrectiveBuild: (buildContext: string, options?: CorrectiveBuildOptions) => Promise<string | null>;
  runCorrectiveReroute: () => Promise<string | null>;
  logWarn: (obj: Record<string, unknown>, msg: string) => void;
}

/**
 * Run the terminal response-guard sequence and return the corrected, user-facing answer.
 * `ctx.guardrailEvents` is appended in place and `ctx.incrementDelegationCount()` bumps the
 * shared per-turn counter, exactly as the inline original did — so the caller reads that
 * mutated state back after the call. Every branch, condition, audit event, severity, and the
 * ordering are the inline span moved verbatim (only enclosing free-var reads became ctx.x).
 */
/**
 * The riskGatedQA one-shot criteria verification is redundant when the QA delivery loop will check
 * the same criteria — and the loop is a no-op without criteria, so then the one-shot stays.
 */
export function oneShotCriteriaVerifyIsRedundant(qaDeliveryLoopOn: boolean, criteriaCount: number): boolean {
  return qaDeliveryLoopOn && criteriaCount > 0;
}

/**
 * Whether a file the answer names really exists — on disk at that workspace-relative path, or
 * among the paths this session's tools recorded (an earlier turn's artifact). Only a PURE pointer
 * at real files is excused by this (claimsArtifactWrittenButUnproduced). The match is by whole
 * path segments, and a bare file name only matches a recorded file of exactly that path: "index.html"
 * must not borrow the existence of apps/old/index.html. Lazy and fail-closed to "missing": a lookup
 * error must never excuse a fabricated file.
 */
export function answerReferencedFileExists(session: Pick<AgentSession, "getWorkspacePath" | "getHistory">): (ref: string) => boolean {
  let onDisk: ((token: string) => boolean) | undefined;
  let recorded: string[] | undefined;
  return (ref) => {
    try {
      const normalized = ref.replace(/^\.?\//, "");
      onDisk ??= workspaceFileExists(session.getWorkspacePath());
      if (onDisk(normalized)) return true;
      recorded ??= collectSessionArtifactPaths(session.getHistory()).map((path) => path.replace(/^\.?\//, ""));
      return recorded.some((path) => path === normalized || (normalized.includes("/") && path.endsWith(`/${normalized}`)));
    } catch {
      return false;
    }
  };
}

/**
 * The one line a kept answer gains after the completion gate's corrective build: the files it
 * repaired, and the ones it could not. Null when there are neither. Fixed text, so in the language
 * the person wrote in (localizedFixedText); file paths as the workspace names them.
 */
export function repairedArtifactsNote(repaired: readonly string[], unrepaired: readonly string[]): string | null {
  const { de, en } = repairedArtifactsSaid(repaired, unrepaired);
  if (de.length === 0) return null;
  return localizedFixedText({ de: `Hinweis: ${de.join(" ")}`, en: `Note: ${en.join(" ")}` });
}

/** The same beside a stage (citation-honesty.ts notedBeside): all of it is for the caption, what is still broken last. */
export function repairedArtifactsBeside(repaired: readonly string[], unrepaired: readonly string[]): { de: string; en: string } {
  // Together: one name for two files said that the same file is repaired and still broken.
  const said = filesSaid([...repaired, ...unrepaired]);
  const { de, en } = repairedArtifactsSaid(said.slice(0, repaired.length), said.slice(repaired.length));
  return { de: `⚠️ **${de.join(" ")}**`, en: `⚠️ **${en.join(" ")}**` };
}

function repairedArtifactsSaid(repaired: readonly string[], unrepaired: readonly string[]): { de: string[]; en: string[] } {
  const de: string[] = [];
  const en: string[] = [];
  if (repaired.length > 0) {
    const files = repaired.join(", ");
    de.push(repaired.length === 1
      ? `${files} war unvollständig oder fehlerhaft und wurde nachträglich repariert.`
      : `${files} waren unvollständig oder fehlerhaft und wurden nachträglich repariert.`);
    en.push(repaired.length === 1
      ? `${files} was incomplete or broken and has been repaired since.`
      : `${files} were incomplete or broken and have been repaired since.`);
  }
  if (unrepaired.length > 0) {
    const files = unrepaired.join(", ");
    de.push(unrepaired.length === 1
      ? `${files} ist weiterhin unvollständig oder fehlerhaft; die automatische Reparatur hat das nicht behoben.`
      : `${files} sind weiterhin unvollständig oder fehlerhaft; die automatische Reparatur hat das nicht behoben.`);
    en.push(unrepaired.length === 1
      ? `${files} is still incomplete or broken; the automatic repair did not fix it.`
      : `${files} are still incomplete or broken; the automatic repair did not fix them.`);
  }
  return { de, en };
}

/**
 * What the false-completion guard asks the model to write instead of a claim nothing backs. It names
 * what this turn's tools reported as failed (turnToolFailureLines): when one of them is why nothing
 * was changed, that is what the user needs to hear. It used to ask for what the turn did and an
 * offer to build the file now, whatever had stopped it; in the E2E run of 2026-10-22 the file to
 * update did not exist, the user had said not to create one, and the reply offered to build it.
 */
export function falseCompletionRewriteInstruction(failures: readonly string[]): string {
  const reported = failures.length > 0
    ? ` This turn's tools reported these failures:\n${failures.map((line) => `- ${line}`).join("\n")}\nIf one of them is why the artifact was not created or changed, say so plainly, in the user's terms.`
    : "";
  return "Your draft claims the requested file/presentation/document was created, updated, inserted, or embedded — OR it re-pastes an earlier turn's answer almost verbatim — but NOTHING was actually written to the workspace in THIS turn (no file was produced). Do NOT claim it was created or changed and do NOT re-post a previous turn's answer as if this turn's request were done. "
    + `Reply briefly and honestly ${IN_REPLY_LANGUAGE}: state plainly that the artifact was NOT created or modified this turn and summarize what you actually DID (e.g. gathered/listed information).${reported} `
    + "Then offer the next step that fits what stopped it and what the user asked for (never one the user ruled out). Do NOT invent a file path and do NOT restate a success you cannot point to in this turn's own results.";
}

/** The reply the false-completion guard ships when the model's rewrite cannot be used: fixed text, with the failures the turn's tools reported. */
export function falseCompletionFallback(failures: readonly string[]): string {
  if (failures.length === 0) {
    return localizedFixedText({
      de: "Ich habe die angeforderte Datei in diesem Schritt **nicht** erstellt oder geändert — ich habe nur die angefragten Informationen gesammelt. Bestätige kurz, dann lasse ich den passenden Spezialisten die Datei jetzt damit bauen bzw. aktualisieren.",
      en: "I did **not** create or modify the requested file in this turn — I only gathered the requested information. Confirm and I'll have the right specialist build or update it now.",
    });
  }
  const list = failures.map((line) => `- ${line}`).join("\n");
  return localizedFixedText({
    de: `Ich habe die angeforderte Datei in diesem Schritt **nicht** erstellt oder geändert. Gemeldet wurde:\n${list}\n\nSag mir, wie es weitergehen soll.`,
    en: `I did **not** create or modify the requested file in this turn. What was reported:\n${list}\n\nTell me how you'd like to proceed.`,
  });
}

/** What goes out in place of an answer that is not honest about failed work, where nothing was recovered to write one from.
 *  A part of the work may have been done: "yes" to "shall I try it again?" had a line written into a file twice. */
export function failedWorkFallback(failures: readonly string[]): string {
  if (failures.length === 0) {
    return localizedFixedText({
      de: "Das hat nicht geklappt: Dieser Lauf hat nichts ergeben, was ich belegen kann. Soll ich es noch einmal versuchen?",
      en: "That did not work: this run brought nothing I can back up. Shall I try again?",
    });
  }
  const list = failures.map((line) => `- ${line}`).join("\n");
  return localizedFixedText({
    de: `Dabei hat etwas nicht geklappt. Gemeldet wurde:\n${list}\n\nMehr kann ich dazu nicht belegen. Soll ich das, was nicht geklappt hat, noch einmal versuchen?`,
    en: `Something about this did not work. What was reported:\n${list}\n\nI can't back up anything beyond that. Shall I try again what did not work?`,
  });
}

/** A file's content hash, or null when it cannot be read: what tells a file a build changed from one it did not. */
function artifactFingerprint(absPath: string): string | null {
  try {
    return createHash("sha1").update(readFileSync(absPath)).digest("hex");
  } catch {
    return null;
  }
}

export async function applyTerminalResponseGuards(ctx: TerminalGuardContext): Promise<string> {
  const { signal, session, provider, userMessage, toolContext, deliverableIntent, initialDynamicGuidance, guardrailEvents } = ctx;
  const { rawResponse, iterationCount, effectiveToolIterations, terminalFinishReason, toolCallsRequested } = ctx;
  const { currentTurnHasExecutableOrchestration, turnStartedAtMs } = ctx;
  // Every completion-claim check below reads the same workspace (2026-10-05: a claim now needs
  // claim grammar, and a pointer at a file that exists is not one). A file that was fetched from a server or
  // edited here leaves no attachment: its true "saved as exports/customers.csv" was taken for a false one.
  const artifactClaimOptions = {
    fileExists: answerReferencedFileExists(session),
    ...(turnStartedAtMs === undefined ? {} : {
      namesNewFile: namesFileWrittenSince(session.getWorkspacePath(), turnStartedAtMs, [], filesWrittenIn(session.id, session.getWorkspacePath())),
    }),
  };

  let finalResponse = await ctx.finalizeUserFacingAssistantResponse(rawResponse, effectiveToolIterations, session, provider, signal);
  /** The answer with what stands beside it on a stage: read alone, a caption leaves out what the table there says. */
  const asShown = (answer: string): string => currentRequestContext()?.stage?.withShown(answer) ?? answer;

  // General shared-facts synthesis backstop — fires for ALL turns (not just source-sensitive)
  // when the final response looks like a raw dump or is suspiciously short after orchestration
  // ran. The source-sensitive path below handles `sourceSensitive` cases; this catches the
  // general research case (BOM, hardware design, multi-source comparison, etc.) where the
  // researcher gathered good shared facts but forceSynthesis timed out or the model echoed
  // raw auto_xxx_yyy key names instead of synthesizing them into prose.
  if (
    !ctx.skipDraftRecovery
    && currentTurnHasExecutableOrchestration
    && !initialDynamicGuidance?.sourceSensitive
    && (
      looksLikeRawSharedFactsDump(finalResponse)
      || looksLikeOrchestrationOnlyEvidence(finalResponse)
      || (ctx.forcedSynthesisFired && finalResponse.length < shortestAnswer(600))
    )
  ) {
    const sharedFactsEvidence = await getSharedFactsEvidenceForFinalSynthesis(session.id, 6_000);
    const delegateEvidence = findRecentDelegateEvidence(session.getHistory(), { scopeToCurrentTurn: true });
    const recoveryEvidence = chooseBetterRecoveryEvidence(delegateEvidence, sharedFactsEvidence, { preferHigherScore: true });
    if (recoveryEvidence && !looksLikeWeakRecoveryEvidence(recoveryEvidence.evidence)) {
      const synthesized = await ctx.forceSynthesis(
        session,
        provider,
        signal,
        `Research specialists have gathered findings during this turn. Synthesize all [SHARED FINDINGS AVAILABLE] entries and the recovered evidence below into a complete, well-structured answer ${IN_REPLY_LANGUAGE}.\n`
        + "Do NOT echo raw key names (e.g. auto_xxx_yyy). Convert every finding into readable, user-facing prose.\n"
        + "Recovered evidence:\n" + recoveryEvidence.evidence.slice(0, 5_000),
      );
      const candidateResponse = synthesized && sanitizeUserFacingAssistantResponse(synthesized, 0);
      if (candidateResponse && (besideStage() || candidateResponse.length > finalResponse.length)) {
        finalResponse = candidateResponse;
        logAudit("guardrail_flagged", {
          type: "general_shared_facts_synthesis_backstop",
          evidenceLength: recoveryEvidence.evidence.length,
          evidenceItems: recoveryEvidence.itemCount,
          originalLength: rawResponse.length,
          synthesizedLength: finalResponse.length,
        }, { sessionId: session.id, channel: session.channel, severity: "warn" });
      } else {
        // Synthesis still failed or was too short — format the evidence at minimum
        finalResponse = formatRecoveryEvidenceForFinalUser(recoveryEvidence.evidence);
        logAudit("guardrail_flagged", {
          type: "general_shared_facts_format_backstop",
          evidenceLength: recoveryEvidence.evidence.length,
          evidenceItems: recoveryEvidence.itemCount,
        }, { sessionId: session.id, channel: session.channel, severity: "warn" });
      }
    }
  }

  // De-lexicalized restoration (orchestration.failedResearchHonestyBackstop, default off): this
  // used to gate on initialDynamicGuidance?.sourceSensitive (now hardwired false). Re-armed from
  // STRUCTURAL failure-signals only — real orchestration ran this turn AND it forced synthesis /
  // a delegation failed / a partial delegation was detected. No keywords, no topic classification:
  // whether the answer is honest about the failure is a question to the routing tier (honest-answer-judge.ts).
  // An answer the turn was cut short for is read as well: after two failures in a row the model had made the
  // prices up, and nobody asked.
  if (
    getConfig().orchestration?.failedResearchHonestyBackstop === true
    && currentTurnHasExecutableOrchestration
    // The person handed over the material (pasted code, configuration, output) and the up-front judge
    // did not find the question source-sensitive: the answer is grounded in the message, and a partial
    // delegation is not a research run that failed. A static review of pasted code was replaced by
    // "Research did not complete" after the analyst's greps of the workspace found nothing (E2E 2026-10-12).
    && !(initialDynamicGuidance?.inlineAnalyticalContent && !ctx.upfrontSourceSensitive)
    && (ctx.consecutiveDelegationFailures > 0 || hasRecentSourceSensitivePartialDelegation(session.getHistory()))
  ) {
    const delegateEvidence = findRecentDelegateEvidence(session.getHistory(), { scopeToCurrentTurn: true });
    const sharedFactsEvidence = await getSharedFactsEvidenceForFinalSynthesis(session.id);
    const recoveryEvidence = chooseBetterRecoveryEvidence(delegateEvidence, sharedFactsEvidence);
    const finalResponseTransparent = looksLikeTransparentIncompleteReport(finalResponse);
    // A single common word ("failed", "attempted", "unable") must NOT alone mark an answer "transparent": a from-memory
    // fabrication that name-drops one while still dumping a dense cluster of unsourced specifics
    // (looksLikeUnsourcedSpecificClaims: ≥4 fact-shape tokens over ≥2 categories) is exactly what must be blocked here.
    const finalResponseAnchored = recoveryEvidence
      ? looksEvidenceAnchored(stripPresentationFormatting(finalResponse), recoveryEvidence.evidence, getConfig().orchestration?.evidenceAnchoringLengthScaled === true)
      : !looksLikeUnsourcedSpecificClaims(finalResponse);
    const { thisTurn, earlier } = await sharedFindingsByTurn(session.id);
    const judged = (answer: string): Promise<boolean | undefined> => isHonestAnswer({
      history: session.getHistory(),
      digest: session.getEarlierSummary(),
      personsWords: [userMessage, ...(toolContext.turnUserWords?.midTurn ?? [])].join("\n\n"),
      findings: thisTurn,
      earlierFindings: earlier,
      computers: linkedComputersNamed(toolContext),
      answer: asShown(answer),
    }, signal);
    const verdict = await judged(finalResponse);
    // Both signs only know English and what is counted: they stand in where the routing tier says nothing, but not for
    // what a turn that ran out of time has just written from its results.
    const honest = verdict ?? (ctx.skipDraftRecovery === true || (finalResponseTransparent && finalResponseAnchored));
    if (!honest && recoveryEvidence) {
      finalResponse = await synthesizeSourceSensitiveEvidenceBackstop(session, provider, signal, recoveryEvidence.evidence)
        ?? (besideStage() && finalResponse.trim() ? finalResponse : formatSourceSensitiveEvidenceBackstop(recoveryEvidence.evidence));
      logAudit("guardrail_flagged", {
        type: "source_sensitive_failed_delegation_evidence_backstop",
        evidenceLength: recoveryEvidence.evidence.length,
        evidenceItems: recoveryEvidence.itemCount,
        originalLength: rawResponse.length,
        judgedHonest: verdict ?? null,
        finalResponseAnchored,
        finalResponseTransparent,
      }, { sessionId: session.id, severity: "warn" });
    } else if (!honest) {
      // What was done stands in reports too short to be written from as evidence, and a fixed text cannot say it.
      const told = await writeCaption(session, provider, signal,
        "Some of the work on this request failed. Write the final answer from the results above alone: say what was done and what did not work, as they tell it, and state no name, number, date or success that they do not hold.",
        "");
      const tellsIt = told !== "" && ((await judged(told)) ?? besideStage());
      finalResponse = tellsIt ? told : failedWorkFallback(besideStage() ? [] : turnToolFailureLines(session.getHistory()));
      logAudit("guardrail_flagged", {
        type: "source_sensitive_final_answer_without_evidence_blocked",
        originalLength: rawResponse.length,
        judgedHonest: verdict ?? null,
        writtenAnew: tellsIt,
      }, { sessionId: session.id, severity: "warn" });
    }
  }

  // Auto-research synthesis (source-sensitive refusal): the model refused to
  // delegate, so the runtime ran a research specialist above and synthesized from
  // the gathered findings — that grounded answer replaces the training-data draft.
  if (ctx.autoResearchAnswer) {
    finalResponse = ctx.autoResearchAnswer;
  }

  // Anti-hallucination caveat: a source-sensitive answer that shipped with
  // NO research evidence (model declined to delegate) gets an explicit
  // unverified banner so pre-assumptions aren't read as confirmed facts.
  // Only for substantial answers — a short "it depends" needs no banner.
  if (ctx.releasedWithoutResearchEvidence && finalResponse.trim().length > 400) {
    finalResponse = prependUnverifiedSourceCaveat(finalResponse, userMessage);
    guardrailEvents.push({ type: "guardrail_flagged", details: "unverified_source_sensitive_answer_caveated" });
    logAudit("guardrail_flagged", {
      type: "unverified_source_sensitive_answer_caveated",
      sourceSensitive: initialDynamicGuidance?.sourceSensitive ?? false,
      freshnessSensitive: initialDynamicGuidance?.freshnessSensitive ?? false,
    }, { sessionId: session.id, severity: "warn" });
  }

  // Citation-honesty guard (orchestration.citationHonestyGuard) — extracted verbatim to
  // agent/turn-terminal-guards.ts (god-file seam). FULLY STRUCTURAL: strips fabricated URL
  // citations + prepends the honest unverified caveat when the answer carries URLs but no
  // real web/research execution ran this turn. See that module for the full rationale.
  ({ finalResponse } = await applyCitationHonestyGuard({
    finalResponse,
    userMessage,
    sessionId: session.id,
    turnToolCallCounts: ctx.turnToolCallCounts,
    turnDelegationCount: ctx.getTurnDelegationCount() - (ctx.getTurnCalculatorDelegationCount?.() ?? 0),
    workflowRunCompletedThisTurn: ctx.workflowRunCompletedThisTurn,
    turnShareFindingCount: ctx.turnShareFindingCount,
    turnKnowledgeBaseSourceUrls: ctx.turnKnowledgeBaseSourceUrls,
    guardrailEvents,
  }));

  // False-completion guard: the turn asked to CREATE or MODIFY an artifact, produced
  // NO artifact this turn (no build delegation surfaced an attachment, no workspace
  // write), yet the answer claims it created/updated/inserted the artifact — ship an
  // honest status instead of the false success (audit 14661623 turn 2: gathered image
  // URLs via one search, never rebuilt the deck, but answered "Die Bilder wurden
  // eingefügt … URLs überprüft"). The three AND-conditions keep real builds (an artifact
  // was produced → skipped) and report-only turns (no claim → skipped) untouched;
  // topic-agnostic. Runs for ALL backends, not only source-sensitive ones. A file saved on
  // another machine is no file here: a turn that worked on one is asked about first.
  const artifactClaimUnbacked = claimsArtifactWrittenButUnproduced(finalResponse, artifactClaimOptions);
  const staleArtifactReplay = !artifactClaimUnbacked
    && looksLikeRegurgitatedPriorAnswer(finalResponse, session.getHistory());
  if (
    (artifactClaimUnbacked || (staleArtifactReplay && deliverableIntent.wantsArtifactMutation))
    && ctx.collectTurnArtifactAttachments(session).length === 0
    && await ctx.elsewhere.fileIsMissing(finalResponse, deliverableIntent.wantsArtifactMutation)
  ) {
    logAudit("guardrail_flagged", {
      type: "artifact_completion_claim_unbacked_suppressed",
      reason: staleArtifactReplay ? "stale_prior_answer_replayed_on_failed_build" : "false_completion_claim",
      finishReason: terminalFinishReason,
      answerLength: finalResponse.length,
    }, { sessionId: session.id, channel: session.channel, severity: "warn" });
    const failures = turnToolFailureLines(session.getHistory());
    const honest = await ctx.forceSynthesis(session, provider, signal, falseCompletionRewriteInstruction(failures));
    const candidate = honest ? sanitizeUserFacingAssistantResponse(honest, iterationCount) : null;
    finalResponse = (candidate && candidate.trim().length >= 40
      && !isExecutionChatterOnly(candidate)
      && !claimsArtifactWrittenButUnproduced(candidate, artifactClaimOptions)
      && !looksLikeRegurgitatedPriorAnswer(candidate, session.getHistory()))
      ? candidate
      : falseCompletionFallback(failures);
  }

  // Tracks whether an ACCEPTANCE-CRITERIA QA check actually ran this turn (the
  // riskGatedQA criteria-verify or the qaDeliveryLoop) — those fold a consistency check
  // in, so the plan-less deliverable-consistency gate below skips when one did, avoiding
  // a redundant slow-model call. NOT set by the evidence-anchoring path (that checks
  // grounding, not internal consistency), so source-sensitive plan-less turns still get
  // the consistency gate.
  let acceptanceCriteriaQaRan = false;

  // Risk-gated auto-verify QA gate: for high-stakes turns that recorded a
  // plan with acceptance criteria, check the answer against those criteria
  // and repair if it falls short. Source-sensitive turns were already
  // anchored by the evidence backstop above, so they skip the redundant
  // verify call. Low-stakes / chat turns skip this one-shot check; while qaDeliveryLoop is on,
  // the loop replaces it on every plan with criteria, whatever the risk tier.
  if (effectiveOrchestration().riskGatedQA) {
    const qaPlan = await loadTurnPlan(session.id);
    const invokedApprovalGatedTool = [...ctx.turnToolCallCounts.keys()].some(requiresApproval);
    const risk = classifyTurnRisk({
      planRiskTier: qaPlan?.riskTier,
      sourceSensitive: initialDynamicGuidance?.sourceSensitive ?? false,
      freshnessSensitive: initialDynamicGuidance?.freshnessSensitive ?? false,
      invokedApprovalGatedTool,
    });
    // Universal grounding gate (orchestration.evidenceAnchoringOnGatheredEvidence, default off).
    // A turn that delegated SUCCESSFULLY can still ship a training-data answer while the verified
    // findings sit unused in shared facts (audit fe496ec5: fabricated news bulletin). The de-lex
    // hardwired the old sourceSensitive/freshnessSensitive gate off, killing this. Re-arm on PURELY
    // STRUCTURAL turn-state — real orchestration ran this turn AND produced curated shared facts the
    // answer does not reference (the cheap deterministic answerNeedsEvidenceAnchoringRepair, evidence-
    // token overlap; no keyword table, no sourceSensitive read). Runs independent of the plan-derived
    // risk tier so a plan-less research turn is covered; when off, control falls through to the
    // acceptance-criteria arm exactly as before.
    const realOrchestrationRan = ctx.getTurnDelegationCount() > (ctx.getTurnCalculatorDelegationCount?.() ?? 0) || ctx.workflowRunCompletedThisTurn;
    const anchorEvidence = (
      getConfig().orchestration?.evidenceAnchoringOnGatheredEvidence === true
      && effectiveOrchestration().qaEvidenceAnchoring
      && realOrchestrationRan
      && !signal.aborted
    )
      ? await getSharedFactsEvidenceForFinalSynthesis(session.id)
      : null;
    let evidenceAnchoringRepairRan = false;
    if (anchorEvidence && (anchorEvidence.itemCount ?? 0) > 0 && answerNeedsEvidenceAnchoringRepair(finalResponse, anchorEvidence.evidence, getConfig().orchestration?.evidenceAnchoringLengthScaled === true)) {
      evidenceAnchoringRepairRan = true;
      const anchorInstruction = [
        "EVIDENCE-ANCHORING REPAIR:",
        `Your previous answer did not reference the verified findings this run gathered. Re-write the answer so it is grounded in the findings below, ${IN_REPLY_LANGUAGE}.`,
        "Use ONLY these findings plus this conversation's tool results. Do not invent any specifics — names, numbers, dates, sources, or claims — beyond them. Mark anything the findings do not support as unverified/incomplete.",
        "Keep it a concise, useful answer — do not dump raw tool traces or page snapshots.",
        "Verified findings:",
        anchorEvidence.evidence.trim(),
      ].join("\n");
      const reanchored = await ctx.forceSynthesis(session, provider, signal, anchorInstruction);
      const candidate = reanchored ? sanitizeUserFacingAssistantResponse(reanchored, 0) : null;
      if (
        candidate
        && candidate.trim().length >= Math.min(200, Math.floor(finalResponse.trim().length * 0.5))
        && looksEvidenceAnchored(stripPresentationFormatting(candidate), anchorEvidence.evidence, getConfig().orchestration?.evidenceAnchoringLengthScaled === true)
      ) {
        finalResponse = candidate;
        guardrailEvents.push({ type: "guardrail_flagged", details: "qa_evidence_anchoring_repaired" });
        logAudit("flow_verification_repaired", { reason: "unanchored_to_shared_findings", evidenceItems: anchorEvidence.itemCount }, { sessionId: session.id, severity: "warn" });
      } else {
        logAudit("flow_high_stakes_unverified", { reason: "answer_unanchored_repair_failed", evidenceItems: anchorEvidence.itemCount }, { sessionId: session.id, severity: "warn" });
      }
    }

    // With the QA delivery loop on, the same criteria are checked again a few lines down, and the
    // loop's check is the one that can send the answer back for more work — so this one-shot
    // verification was a second full-context synthesis call (30–90 s on the single GPU) whose
    // verdict the loop then re-derived. It runs only where the loop will not.
    const qaLoopWillVerify = oneShotCriteriaVerifyIsRedundant(
      effectiveOrchestration().qaDeliveryLoop === true,
      qaPlan?.acceptanceCriteria.length ?? 0,
    );
    if (risk === "high" && !evidenceAnchoringRepairRan && !qaLoopWillVerify) {
      if (qaPlan && qaPlan.acceptanceCriteria.length > 0 && finalResponse.trim().length > 200 && !signal.aborted) {
        acceptanceCriteriaQaRan = true;
        // The answer rides in the instruction: it is not in the history forceSynthesis reads, so
        // "return the SAME answer" asked for one the call had never seen.
        const verifyInstruction = buildCriteriaVerifyInstruction(finalResponse, qaPlan.acceptanceCriteria);
        // Null for an answer too long to hand over whole (answerFitsRepair): a verification that saw
        // only its head would return the head as "the SAME answer", and half the length passes the
        // guard below. Such an answer ships as it is.
        const verified = verifyInstruction ? await ctx.forceSynthesis(session, provider, signal, verifyInstruction) : null;
        const candidate = verified ? sanitizeUserFacingAssistantResponse(verified, 0) : null;
        // Guard against catastrophic truncation — a legitimate repair may
        // shorten the answer (dropping unsupported claims), so allow down to
        // half the length but never accept a stub.
        if (candidate && candidate.trim().length >= Math.min(200, Math.floor(finalResponse.trim().length * 0.5))) {
          const repaired = candidate.trim() !== finalResponse.trim();
          finalResponse = candidate;
          logAudit(repaired ? "flow_verification_repaired" : "flow_verification_passed",
            { acceptanceCriteria: qaPlan.acceptanceCriteria.length, repaired },
            { sessionId: session.id, severity: repaired ? "warn" : "info" });
          if (repaired) guardrailEvents.push({ type: "guardrail_flagged", details: "risk_gated_qa_repaired" });
        } else {
          // Nothing usable came back — no reply, a stub, or no call for an answer too long to hand
          // over — so nothing was checked. It logged as flow_verification_passed, a pass nobody gave
          // (review of the thinking-off verdicts, D3b).
          logAudit("flow_high_stakes_unverified", {
            reason: !verifyInstruction ? "answer_exceeds_repair_budget" : verified ? "verify_returned_a_stub" : "verify_returned_nothing",
            invokedApprovalGatedTool,
          }, { sessionId: session.id, severity: "info" });
        }
      } else {
        logAudit("flow_high_stakes_unverified", { reason: qaPlan ? "no_acceptance_criteria" : "no_plan", invokedApprovalGatedTool }, { sessionId: session.id, severity: "info" });
      }
    }
  }

  // Final QA delivery gate (staged orchestration — docs/staged-orchestration.md):
  // loop back to IMPROVE the answer against the plan's acceptance criteria until a
  // QA check passes or the round budget is spent — the "send it back to the
  // coordinator until the QA agent says it's fine" stage. Runs AFTER the one-shot
  // riskGatedQA repair above and BEFORE the downstream safety guards (redaction,
  // fabrication/honesty banners) so an improved answer is re-validated by them.
  // Flag-gated default-off and a no-op without a plan+criteria, so chat / plan-less
  // turns are unaffected; fails open (never blocks delivery).
  if (effectiveOrchestration().qaDeliveryLoop && !signal.aborted && finalResponse.trim().length > 200) {
    const dlPlan = await loadTurnPlan(session.id);
    const criteria = dlPlan?.acceptanceCriteria ?? [];
    if (criteria.length > 0) {
      acceptanceCriteriaQaRan = true;
      // The plan's steps that did not run: a rewrite cannot do their work, so a failing verdict gets
      // no rewrite (the escalation below can do it), and the answer that ships says which ones.
      const { planStepsNotRunThisTurn } = await import("../tools/plan-executor.js");
      const stepsNotRun = dlPlan ? planStepsNotRunThisTurn(dlPlan, session.getHistory()) : [];
      // Coordinator escalation (orchestration.qaDeliveryLoopEscalateToCoordinator):
      // when a cheap re-synthesis round has already failed the re-check, the gap
      // needs NEW work, not a rewrite — hand the flaws to the coordinator to make a
      // plan and execute it. Reuses the established post-loop delegation path; the
      // built artifact (if any) surfaces via the recorded assistant+tool pair.
      const qaEscalate = effectiveOrchestration().qaDeliveryLoopEscalateToCoordinator
        ? async (current: string, flaws: string, crit: string[]): Promise<string | null> => {
            if (signal.aborted) return null;
            const task = "QA RE-PLAN — the delivered answer STILL fails these acceptance criteria after a rewrite, "
              + "which means the gap needs real work, not re-wording. Make a focused plan to fix EXACTLY these flaws "
              + "and execute it (re-research or re-build as needed), then return the COMPLETE corrected deliverable "
              + `${IN_REPLY_LANGUAGE}. Ground every claim in tool results; do not fabricate to satisfy a criterion — if `
              + "something genuinely cannot be verified, say so. "
              // A flaw in what was done (a form submitted with a value the user did not choose)
              // escalates reliably now that an honest answer reporting it still fails; the
              // re-plan must neither deny it nor do it again (review 2026-10-12).
              + `${QA_ACTION_HONESTY_RULE} Do not repeat an action that already took effect (a submission, a sent message, a booking).`
              + "\n\nUnmet criteria / flaws:\n" + flaws
              + "\n\nAcceptance criteria:\n" + crit.map((c, i) => `${i + 1}. ${c}`).join("\n")
              + (stepsNotRun.length > 0
                ? "\n\nPlanned steps that did not run this turn:\n" + stepsNotRun.map((step) => `- ${step.id}: ${step.description}`).join("\n")
                : "")
              + currentAnswerBlock(current);
            try {
              const callId = `qaescalate_${Date.now().toString(36)}`;
              const res = await executeVisibleTool(ctx.toolSteps, callId, "delegate_to_agent", {
                agentName: "mission_coordinator",
                task,
              }, { ...toolContext, allowDelegationAfterOperatorStop: true });
              ctx.incrementDelegationCount();
              // Record the delegation so any artifact the coordinator built surfaces as
              // a download and history stays valid (mirrors the corrective-build path).
              session.addMessage({
                role: "assistant", content: "",
                tool_calls: [{ id: callId, type: "function", function: { name: "delegate_to_agent", arguments: JSON.stringify({ agentName: "mission_coordinator", task: "QA RE-PLAN (coordinator escalation)" }) } }],
              });
              session.addMessage({
                role: "tool",
                content: (res.success ? res.output : (res.error?.trim() ? `Error: ${res.error}` : res.output)).slice(0, 4_000),
                tool_call_id: callId, metadata: res.metadata,
              });
              if (!res.success) return null;
              // The coordinator's answer, not delegate_to_agent's frame around it ("[mission_coordinator]:").
              const candidate = sanitizeUserFacingAssistantResponse(stripDelegateRelayFrame(res.output), 0);
              // Reject a catastrophic shrink (a short "I built X" summary must not replace a long answer).
              if (candidate.trim().length < Math.min(200, Math.floor(current.trim().length * 0.5))) return null;
              return candidate;
            } catch (err) {
              ctx.logWarn({ err, sessionId: session.id }, "QA delivery coordinator escalation failed");
              return null;
            }
          }
        : undefined;
      const gate = await timedPhase("qaDeliveryLoop", () => ctx.runQaDeliveryGate(
        session, provider, signal, finalResponse, criteria,
        effectiveOrchestration().qaDeliveryLoopMaxRounds,
        qaEscalate,
        effectiveOrchestration().qaEvidenceRequired,
        stepsNotRun.length > 0,
      ));
      if (gate.changed) {
        finalResponse = gate.answer;
        // The precomputed outputScan only covered the original raw response — re-run
        // the cheap deterministic secret scan on the improved text before it ships.
        const rescan = scanOutput(finalResponse);
        if (!rescan.safe && rescan.redacted) {
          finalResponse = rescan.redacted;
          guardrailEvents.push({ type: "output_redacted", details: (rescan.detectedTypes ?? []).join(", ") });
        }
        guardrailEvents.push({ type: "guardrail_flagged", details: gate.escalated ? "qa_delivery_loop_escalated" : "qa_delivery_loop_improved" });
      }
      // Failed, unrepaired, and planned work missing: the answer says which steps did not run and
      // that its "checked" is not backed by them, instead of shipping silently.
      const planStepsCaveated = stepsNotRun.length > 0 && gate.status === "fail" && !gate.changed;
      // A verdict failed the very text that ships and nothing repaired it: the user reads what the
      // check found before the claims it found wrong (2e243cb6 shipped "signed" over an unsigned
      // file, its rewrite withheld, without a word). The steps caveat already says it on its own, and
      // so does an answer that owns up to what was found.
      const objected = Boolean(gate.shippedFlaws) && !planStepsCaveated;
      const objectionAlreadySaid = objected && await saysItItself(asShown(finalResponse), gate.shippedFlaws!, signal);
      const failedAnswerCaveated = objected && !objectionAlreadySaid;
      if (failedAnswerCaveated) {
        finalResponse = prependQaFailedCaveat(finalResponse, gate.shippedFlaws!);
        guardrailEvents.push({ type: "guardrail_flagged", details: "qa_delivery_loop_failed_answer" });
      } else if (gate.unverified) {
        // No-PASS-without-evidence (orchestration.qaEvidenceRequired): the answer PASSED but the
        // reviewer cited no verifiable ground — ship it (fail-open preserved) with an honesty
        // caveat rather than presenting it as QA-confirmed. Runs after any improve()/redaction.
        finalResponse = prependUnverifiedQaCaveat(finalResponse);
        guardrailEvents.push({ type: "guardrail_flagged", details: "qa_delivery_loop_unverified" });
      }
      if (planStepsCaveated) {
        finalResponse = prependPlanStepsNotRunCaveat(finalResponse, stepsNotRun.map((step) => step.description));
        guardrailEvents.push({ type: "guardrail_flagged", details: "qa_plan_steps_not_run" });
      }
      if (ctx.scorecardSignals) {
        ctx.scorecardSignals.criteriaTotal = criteria.length;
        ctx.scorecardSignals.criteriaCovered = gate.status === "pass" ? criteria.length : null;
        ctx.scorecardSignals.qaStatus = gate.status;
        ctx.scorecardSignals.qaRounds = gate.rounds;
        ctx.scorecardSignals.qaEvidencePresent = Boolean(gate.evidence);
        ctx.scorecardSignals.artifactProbeStatus = gate.artifactProbeStatus;
        ctx.scorecardSignals.artifactProbeCount = gate.artifactProbeCount;
      }
      logAudit("flow_verification_passed", {
        reason: "qa_delivery_loop",
        rounds: gate.rounds,
        passed: gate.passed,
        status: gate.status,
        ...(gate.evidence ? { qaEvidence: gate.evidence } : {}),
        unverified: gate.unverified,
        ...(gate.noVerdict ? { noVerdict: true } : {}),
        improved: gate.changed,
        escalated: gate.escalated,
        acceptanceCriteria: criteria.length,
        ...qaFlawsForAudit(gate.flaws),
        ...(gate.repairSkipped ? { repairSkipped: gate.repairSkipped } : {}),
        ...(gate.repairWithheld ? { repairWithheld: true } : {}),
        ...(failedAnswerCaveated ? { failedAnswerCaveated: true } : {}),
        ...(objectionAlreadySaid ? { objectionAlreadySaid: true } : {}),
        ...(gate.contests ? { qaContest: gate.contests } : {}),
        ...(stepsNotRun.length > 0 ? { planStepsNotRun: stepsNotRun.map((step) => step.id) } : {}),
      }, { sessionId: session.id, severity: gate.changed || gate.unverified || failedAnswerCaveated || stepsNotRun.length > 0 ? "warn" : "info" });
    }
  }

  // A downstream guard that REPLACES the answer after the QA gate ran invalidates the
  // latched QA signals: the scorecard must not describe text QA never saw. Downgrade to
  // unverified rather than clearing — QA did run, but its verdict no longer applies.
  const invalidateQaSignals = (): void => {
    if (ctx.scorecardSignals && ctx.scorecardSignals.qaStatus !== "not_run") {
      ctx.scorecardSignals.qaStatus = "unverified";
      ctx.scorecardSignals.qaEvidencePresent = false;
      ctx.scorecardSignals.criteriaCovered = null;
    }
  };

  // Deliverable self-consistency gate (audit 17f53ed0): plan-less deliverable turns get
  // NO acceptance-criteria QA, so an internally inconsistent answer ships — a price quote
  // recommending 10k for ~10 weeks while itself stating a 90–120 €/h market rate (≈37 €/h),
  // which the user had to correct three times. For a substantive deliverable the
  // acceptance-criteria gates did NOT cover, run one bounded check: do the answer's own
  // figures/arithmetic cohere and contradict nothing the user explicitly stated? Concrete
  // contradictions → a fix-only repair. Structural trigger (length + no acceptance-criteria
  // QA), fails open, flag-gated default-off (one extra synthesis-tier call per plan-less
  // deliverable on the slow local model). Runs BEFORE the downstream safety guards so the
  // repaired text is re-scanned/re-validated by them.
  if (
    shouldCheckDeliverableConsistency({
      enabled: effectiveOrchestration().deliverableConsistencyQa,
      aborted: signal.aborted,
      finalResponse,
      acceptanceCriteriaQaRan,
      delegationCount: ctx.getTurnDelegationCount(),
    })
  ) {
    const userStatements = collectUserStatements(session.getHistory(), 2000);
    // Timed as its own stage, like the delivery loop: its verdict and repair calls ran outside
    // every counter turn_performance keeps, so their time landed in untrackedMs unnamed.
    const gate = await timedPhase("deliverableConsistencyQa", () => ctx.runDeliverableConsistencyGate(
      session, provider, signal, finalResponse, userStatements,
      effectiveOrchestration().deliverableConsistencyQaMaxRounds,
    ));
    if (gate.changed) {
      finalResponse = gate.answer;
      invalidateQaSignals();
      // The precomputed outputScan only covered the original response — re-run the cheap
      // deterministic secret scan on the corrected text before it ships.
      const rescan = scanOutput(finalResponse);
      if (!rescan.safe && rescan.redacted) {
        finalResponse = rescan.redacted;
        guardrailEvents.push({ type: "output_redacted", details: (rescan.detectedTypes ?? []).join(", ") });
      }
      guardrailEvents.push({ type: "guardrail_flagged", details: "deliverable_consistency_repaired" });
    }
    // A contradiction the check named in the very text that ships, unrepaired: said, not shipped silently.
    if (gate.shippedFlaws) {
      finalResponse = prependQaFailedCaveat(finalResponse, gate.shippedFlaws);
      guardrailEvents.push({ type: "guardrail_flagged", details: "deliverable_consistency_failed_answer" });
    }
    // An empty or unparseable verdict is no verdict: it used to log as
    // deliverable_consistency_passed with passed:true, a pass nobody gave. A FAIL whose repair
    // returned nothing logged as "passed" too, with passed:false in its own row (review of the
    // thinking-off verdicts, D3c).
    logAudit(
      gate.changed
        ? "deliverable_consistency_repaired"
        : gate.noVerdict ? "deliverable_consistency_unverified"
          : gate.passed ? "deliverable_consistency_passed" : "deliverable_consistency_failed",
      { rounds: gate.rounds, passed: gate.passed, status: gate.status, repaired: gate.changed, ...(gate.noVerdict ? { noVerdict: true } : {}), ...qaFlawsForAudit(gate.flaws), ...(gate.repairSkipped ? { repairSkipped: gate.repairSkipped } : {}), ...(gate.shippedFlaws ? { failedAnswerCaveated: true } : {}) },
      { sessionId: session.id, severity: gate.changed || gate.shippedFlaws ? "warn" : "info" });
  }

  // Completion QA gate (normal-stop path): the user asked to BUILD an interactive/served
  // app, the model finished a turn (finishReason stop) describing a CONCEPT, but no real
  // artifact was produced → run ONE corrective build and ship the built app instead of the
  // description. Scoped to app/served deliverables (web_coder/backend_coder) so plain
  // reports/decks the model already wrote inline still ship as-is. Bounded by the shared
  // qaCorrectiveBuildUsed latch. (The forced-terminal path has its own build gate above.)
  //
  // Unfilled markers or a page that does not run, read straight off disk — the same evidence
  // the sub-agent's own resume detection uses, so the corrective build it triggers arrives in
  // repair mode with the fault named rather than starting over. The files, workspace-relative,
  // so the reply can name what the build repaired. Markers are counted first: establishing
  // whether a page runs costs a child process, so it is only asked when no marker answered.
  const artifactScope: ArtifactScanScope = { modifiedSinceMs: turnStartedAtMs };
  const incompleteArtifactFiles = async (workspacePath: string): Promise<string[]> => {
    try {
      const unfilled = findUnfilledStubFiles(workspacePath, artifactScope).files;
      if (unfilled.length > 0) return unfilled;
      return (await findBrokenBuiltPageFiles(workspacePath, artifactScope)).map((page) => page.file);
    } catch {
      return [];   // a scan failure must never manufacture a rebuild
    }
  };

  // Hoisted out of the condition below: establishing whether a page runs now costs a child
  // process, so it is only asked when everything cheaper has already said yes.
  const qaGateEligible = effectiveOrchestration().finalResponseQaGate
    && !ctx.getQaCorrectiveBuildUsed()
    && !signal.aborted
    && deliverableIntent.wantsArtifact;
  // "Described it instead of building it" stays scoped to app builds: for a deck or a
  // report the model writing the content inline IS the deliverable, and forcing a build
  // there would be wrong. So it would be for what belongs on another machine.
  const describedInsteadOfBuilding = qaGateEligible
    && deliverableIntent.isAppBuild
    && ctx.collectTurnArtifactAttachments(session).length === 0
    && !(await ctx.elsewhere.nothingToBuildHere(finalResponse));
  // AN ARTIFACT THAT EXISTS BUT DOES NOT WORK NEEDS THE BUILD JUST AS MUCH.
  //
  // This gate asked only "was an artifact produced", because it was written for the
  // model that DESCRIBES an app instead of building one. The clean-slate validation run
  // hit the other shape: a real 20 KB artifact with two subsystems unwritten, failing its
  // probe and its QA gate — and because a file existed, the one mechanism that could have
  // finished it was skipped, and the turn shipped a partial with an honest apology.
  //
  // The QA loop cannot close this itself: its improve() rewrites the ANSWER, never the
  // file. Only a build can fix a build, and the evidence for needing one is on disk.
  // A BROKEN ARTIFACT IS BROKEN WHOEVER BUILT IT.
  //
  // isAppBuild is `builder !== "content_writer"` — which agent won the bid — and the
  // second validation run routed a playable browser game to content_writer. So a page
  // that throws before it draws was classified as not-an-app-build and skipped the one
  // guard that could have repaired it, on the basis of a routing decision that has
  // nothing to do with whether the file works. The disk evidence is structural and does
  // not care who wrote it.
  const faultyArtifacts = qaGateEligible && !describedInsteadOfBuilding
    ? await incompleteArtifactFiles(session.getWorkspacePath())
    : [];
  if (qaGateEligible && (describedInsteadOfBuilding || faultyArtifacts.length > 0)) {
    const factsCtx = initialDynamicGuidance?.sourceSensitive
      ? ((await getSharedFactsEvidenceForFinalSynthesis(session.id))?.evidence ?? "")
      : "";
    // A source-sensitive build still needs gathered facts (don't build from nothing).
    if (!initialDynamicGuidance?.sourceSensitive || factsCtx.trim().length > 0) {
      // A REPAIR DOES NOT REPLACE THE ANSWER IT WAS NOT ABOUT.
      //
      // The build's confirmation is the answer when the turn described an app instead of
      // building it, or wrote too little to be one. A turn that answered and left a faulty
      // file has an answer of its own: in the E2E run of 2026-10-12 a scene's research brief
      // (the founding year, the headcount, the three sites, the 18 articles) was replaced by
      // the build's fixed "Die angeforderte Datei wurde erstellt: …" after content_writer
      // repaired one function of the evidence ledger the scene had also written, and the
      // user got none of the facts. Such a turn keeps its answer and gains one line naming
      // what the build repaired, or what it could not, as the files say once it has run.
      // Decided before the build, which then writes no confirmation: one synthesis call on the
      // slow model, whose text this path would discard.
      const keepsAnswer = !describedInsteadOfBuilding && finalResponse.trim().length >= shortestAnswer(MIN_SUBSTANTIVE_REPLY_CHARS);
      // What each file held before the build, so a repair is claimed only for a file it changed.
      const workspacePath = session.getWorkspacePath();
      const before = keepsAnswer
        ? new Map(faultyArtifacts.map((file) => [file, artifactFingerprint(resolvePath(workspacePath, file))]))
        : new Map<string, string | null>();
      const built = keepsAnswer
        ? await ctx.runCorrectiveBuild(factsCtx, { confirm: false })
        : await ctx.runCorrectiveBuild(factsCtx);
      if (!keepsAnswer) {
        if (built) {
          finalResponse = built;
          invalidateQaSignals();
          guardrailEvents.push({ type: "guardrail_flagged", details: "final_qa_corrective_build_normal_path" });
        }
      } else if (ctx.getQaCorrectiveBuildUsed()) {
        // The build ran (the latch is set as it delegates). Both scans again, held to the files
        // it was asked to repair and without the marker shortcut, and each file is judged on what
        // they say, never on what the build reported about itself:
        //   - repaired: the build changed it, and it now has neither markers nor a failing page;
        //   - still faulty: markers, or a page that fails on its own account;
        //   - nothing either way: a page whose check timed out (the machine's load at that moment
        //     as much as the page), or a file the build did not touch and that now passes, which
        //     says the first verdict was wrong, not that anything was repaired.
        // A scan that fails says nothing either way, so the answer then gains no line.
        const asked = new Set(faultyArtifacts.map((file) => resolvePath(workspacePath, file)));
        const recheckScope: ArtifactScanScope = { ...artifactScope, acceptPath: (abs) => asked.has(resolvePath(abs)) };
        let recheck: { faulty: Set<string>; undecided: Set<string> } | null;
        try {
          const pages = await findBrokenBuiltPageFiles(workspacePath, recheckScope);
          recheck = {
            faulty: new Set([
              ...findUnfilledStubFiles(workspacePath, recheckScope).files,
              ...pages.filter((page) => !page.timedOut).map((page) => page.file),
            ]),
            undecided: new Set(pages.filter((page) => page.timedOut).map((page) => page.file)),
          };
        } catch {
          recheck = null;
        }
        if (recheck) {
          const { faulty, undecided } = recheck;
          const repaired = faultyArtifacts.filter((file) => !faulty.has(file) && !undecided.has(file)
            && existsSync(resolvePath(workspacePath, file))
            && artifactFingerprint(resolvePath(workspacePath, file)) !== before.get(file));
          const unrepaired = faultyArtifacts.filter((file) => faulty.has(file));
          const note = repairedArtifactsNote(repaired, unrepaired);
          if (note) finalResponse = notedBeside(finalResponse, repairedArtifactsBeside(repaired, unrepaired), userMessage) ?? `${finalResponse.trimEnd()}\n\n${note}`;
          if (repaired.length > 0) guardrailEvents.push({ type: "guardrail_flagged", details: "final_qa_corrective_build_repaired_artifact" });
          logAudit("guardrail_flagged", {
            type: "final_qa_corrective_build_repair_checked",
            repaired,
            unrepaired,
            undecided: faultyArtifacts.filter((file) => !repaired.includes(file) && !unrepaired.includes(file)),
            buildReturned: Boolean(built),
          }, { sessionId: session.id, channel: session.channel, severity: unrepaired.length > 0 ? "warn" : "info" });
        }
      }
    }
  }

  // Rescan the CURRENT finalResponse, not the precomputed raw outputScan: synthesis / QA loop /
  // backstop / corrective-build may have rewritten the text since it was scanned, so reusing
  // outputScan.redacted would (a) REVERT every improvement to the redacted RAW draft and (b) MISS
  // a secret a late guard introduced (the raw scan never saw it). Matches the local rescans above.
  const finalScan = scanOutput(finalResponse);
  if (!finalScan.safe && finalScan.redacted) {
    finalResponse = finalScan.redacted;
    guardrailEvents.push({ type: "output_redacted", details: (finalScan.detectedTypes ?? []).join(", ") });
    logAudit("output_redacted", { types: finalScan.detectedTypes }, { sessionId: session.id, severity: "warn" });
  }

  // Zero-work fabrication guard (audit 45d5bae9): a turn that requested NO tool
  // calls and produced NO artifact cannot have built or served anything — yet the
  // slow model sometimes "answers" a build request by FABRICATING a finished
  // deliverable outright: inventing a serve URL (/api/app/3807), a workspace
  // download link, or an "Ich habe die Plattform gebaut" claim, with zero work
  // behind it. This is the worst false-completion (no draft, no file, a link that
  // 404s). Detect it deterministically (no model call) off the conclusive signals —
  // a tool-only link in a zero-tool turn, or a completion claim in a zero-tool/
  // zero-artifact turn — and REPLACE the fabrication (its content is invented, so
  // nothing is worth preserving) with an honest offer to build it for real. Runs
  // before the build-timeout banner so the two never double-process.
  // Third trigger shape (audit 3b7d59a8): the model HAND-WRITES the whole app as an
  // inline HTML document with zero tools — usually truncated by the completion cap
  // (11.4KB, finishReason "length", dead mid-CSS). The runaway_inline_artifact flag
  // is observability-only; THIS is where it gets rerouted into a real build. Scoped
  // to app/artifact-shaped requests so a full-document answer to a genuine "show me
  // the HTML inline" ask in hybrid mode isn't converted against the user's wishes.
  const inlinedAppDocumentInsteadOfBuild =
    (deliverableIntent.isAppBuild || deliverableIntent.wantsArtifact)
    && looksLikeInlinedAppDocument(finalResponse);
  // The completion-claim detector reads only the ANSWER's wording, so scope it to
  // requests that name an artifact at all (noun/filename, no verb needed — the
  // need-phrased audit-13523d73 shape stays covered via mentionsArtifact/isAppBuild).
  // Without this, a plain lookup question gets its answer suppressed over the
  // answer's own phrasing and rerouted into a nonsensical corrective build
  // (session 24826c33: "Schau mal ob ich neue Emails habe" shipped the canned
  // "Der Bau der angeforderten Datei ist fehlgeschlagen" reply). The fabricated
  // tool-link detector stays unscoped: a tool-minted URL is conclusive on any turn.
  const requestIsArtifactShaped =
    deliverableIntent.mentionsArtifact
    || deliverableIntent.wantsArtifactMutation
    || deliverableIntent.isAppBuild;
  if (
    toolCallsRequested === 0
    && ctx.collectTurnArtifactAttachments(session).length === 0
    && (looksLikeFabricatedToolDeliveryLink(finalResponse)
      || (requestIsArtifactShaped && claimsArtifactWrittenButUnproduced(finalResponse, artifactClaimOptions))
      || inlinedAppDocumentInsteadOfBuild)
  ) {
    logAudit("guardrail_flagged", {
      type: "fabricated_zero_work_delivery_suppressed",
      hadFabricatedLink: looksLikeFabricatedToolDeliveryLink(finalResponse),
      hadInlinedAppDocument: inlinedAppDocumentInsteadOfBuild,
      answerLength: finalResponse.length,
    }, { sessionId: session.id, channel: session.channel, severity: "warn" });
    guardrailEvents.push({ type: "guardrail_flagged", details: "fabricated_zero_work_delivery_suppressed" });
    // The model FABRICATED a finished deliverable with zero work. When the REQUEST is
    // artifact-shaped, honor the model's own build judgement: actually build it now
    // (one bounded corrective build) instead of only denying. This turns a useless
    // "I built nothing, confirm" first-turn answer into the real app (audit 13523d73:
    // a fresh "brauche eine Lernplattform … Fragekatalog … multiple-choice" turn
    // fabricated "…erstellt" with 0 tools — the user wants the app, not a denial).
    // Keys off the model's own fabrication, so no brittle need-verb routing keyword is
    // required. When the request is NOT artifact-shaped (only the fabricated-link
    // signal can get here then), or is about another machine, a build would
    // be nonsense — re-route the original request to a specialist instead. Gated behind
    // finalResponseQaGate + the qaCorrectiveBuildUsed latch (runCorrectiveBuild self-guards re-entry); a
    // source-sensitive turn still needs gathered facts. Falls back to the honest
    // message only when the build/reroute produces nothing.
    let fabricationCorrectiveBuild: string | null = null;
    let fabricationBuildAttempted = false;
    let fabricationReroute: string | null = null;
    let fabricationRerouteAttempted = false;
    if (
      effectiveOrchestration().finalResponseQaGate
      && !ctx.getQaCorrectiveBuildUsed()
      && !signal.aborted
    ) {
      if (requestIsArtifactShaped && !(await ctx.elsewhere.nothingToBuildHere(finalResponse))) {
        const factsCtx = initialDynamicGuidance?.sourceSensitive
          ? ((await getSharedFactsEvidenceForFinalSynthesis(session.id))?.evidence ?? "")
          : "";
        if (!initialDynamicGuidance?.sourceSensitive || factsCtx.trim().length > 0) {
          fabricationBuildAttempted = true;
          fabricationCorrectiveBuild = await ctx.runCorrectiveBuild(factsCtx);
        }
      } else {
        // The request never asked for an artifact here (the model fabricated a tool-minted
        // link on e.g. a mail/lookup question) — a BUILD would compound the fabrication
        // with a deliverable nobody wanted. Re-route the ORIGINAL request once instead.
        fabricationRerouteAttempted = true;
        fabricationReroute = await ctx.runCorrectiveReroute();
      }
    }
    if (fabricationCorrectiveBuild) {
      finalResponse = fabricationCorrectiveBuild;
      guardrailEvents.push({ type: "guardrail_flagged", details: "fabricated_zero_work_corrective_build" });
    } else if (fabricationReroute) {
      finalResponse = fabricationReroute;
      guardrailEvents.push({ type: "guardrail_flagged", details: "fabricated_zero_work_corrective_reroute" });
    } else if (fabricationRerouteAttempted) {
      // The reroute produced nothing shippable. NO build ran and none was wanted —
      // the build-framed denials below would invent a "Datei/Bau" that was never
      // part of the request (the session-24826c33 failure shape). Stay in-domain.
      finalResponse = "Meine vorherige Antwort enthielt ein Ergebnis, das durch keine ausgeführte Arbeit gedeckt war — ich habe sie verworfen, und die Weiterleitung an einen Spezialisten hat kein Ergebnis geliefert. Formuliere die Anfrage kurz neu oder bestätige, dann versuche ich es erneut.\n\nMy previous answer referenced a result that no actual work produced — I discarded it, and re-routing the request to a specialist returned nothing either. Rephrase briefly or confirm, and I'll try again.";
    } else if (fabricationBuildAttempted || ctx.getQaCorrectiveBuildUsed()) {
      // A real build WAS attempted and produced no file — saying "no tools ran" here
      // would be its own false statement (audit 0ac7d3fc: the denial claimed nothing
      // ran while a 6-minute corrective build had just failed). Be accurate.
      finalResponse = "Der Bau der angeforderten Datei wurde gestartet, ist aber **fehlgeschlagen** — es wurde keine fertige Datei erstellt, daher existiert ein oben genannter Link/Inhalt nicht. Bestätige kurz, dann starte ich einen neuen Bauversuch.\n\nThe build of the requested file was started but **failed** — no finished file was produced, so any link or deliverable named above does not exist. Confirm and I'll retry the build now.";
    } else {
      finalResponse = "Ich habe in diesem Schritt **nichts** gebaut — es wurden keine Tools ausgeführt und keine Datei oder App erstellt, daher existiert ein oben genannter Link/Inhalt nicht. Bestätige kurz, dann lasse ich den passenden Spezialisten die angeforderte Lösung jetzt **wirklich** bauen.\n\nI did **not** build anything in this turn — no tools ran and no file or app was created, so any link or deliverable named above does not exist. Confirm and I'll have the right specialist actually build it now.";
    }
    // Every branch above replaced the answer wholesale — the latched QA verdict no
    // longer describes the shipped text.
    invalidateQaSignals();
  }

  // Last-line-of-defense honesty net (audit 52c23af8 turn 2): the false-completion
  // guard above tries to rewrite via forceSynthesis, but on the slow local model that
  // re-synthesis can itself re-emit a claiming draft AND the corrected answer was
  // observed getting bypassed before send. This final, deterministic check runs AFTER
  // every synthesis + redaction pass and has nothing written (the model is already
  // timing out; the turn's one question about work elsewhere is all it can ask), so it
  // always lands: if the answer STILL asserts it created/updated an artifact for an
  // artifact-mutation request that produced NO file this turn, prepend an honest banner so
  // the user is never told a file was built when none was. Content is preserved (the inline
  // draft is usually correct) — only the false framing is corrected.
  if (
    claimsArtifactWrittenButUnproduced(finalResponse, artifactClaimOptions)
    && ctx.collectTurnArtifactAttachments(session).length === 0
    && await ctx.elsewhere.fileIsMissing(finalResponse, deliverableIntent.wantsArtifactMutation)
  ) {
    finalResponse = notedBeside(finalResponse, {
      de: "⚠️ **Die angeforderte Datei wurde NICHT erstellt.** Der Bau wurde nicht abgeschlossen. Bestätige, dann lasse ich sie jetzt bauen.",
      en: "⚠️ **The requested file was NOT created.** The build did not complete. Confirm, and I'll have it built now.",
    }, userMessage) ?? "> ⚠️ **Die angeforderte Datei wurde in diesem Schritt NICHT erstellt** (der Bau wurde nicht abgeschlossen). Der folgende Inhalt ist nur ein Text-Entwurf — bestätige, dann lasse ich den Inhalts-Spezialisten die Datei jetzt bauen.\n> _The requested file was **not** created this turn (the build did not complete). The content below is a text draft only — confirm and I'll have the content specialist build the file now._\n\n"
      + finalResponse;
    guardrailEvents.push({ type: "guardrail_flagged", details: "artifact_completion_claim_unbacked_bannered" });
    logAudit("guardrail_flagged", {
      type: "artifact_completion_claim_unbacked_bannered",
      answerLength: finalResponse.length,
    }, { sessionId: session.id, channel: session.channel, severity: "warn" });
  } else {
    // The same honesty net for any request: the answer names, as saved, a file one of this turn's
    // own writes failed to produce (agent/unwritten-file-claims.ts). The guard above needs the
    // request to ask for a file; "visualise this as a diagram" does not, and diagram_designer's
    // "saved under diagramme/abhaengigkeiten.md" after its write had failed went out unflagged.
    const unwritten = unwrittenFilesClaimed(finalResponse, session.getHistory(), artifactClaimOptions.fileExists);
    if (unwritten.length > 0) {
      finalResponse = notedBeside(finalResponse, unwrittenFilesBeside(unwritten), userMessage) ?? unwrittenFilesBanner(unwritten) + finalResponse;
      guardrailEvents.push({ type: "guardrail_flagged", details: "unwritten_file_claimed_bannered" });
      logAudit("guardrail_flagged", {
        type: "unwritten_file_claimed_bannered",
        files: unwritten.slice(0, 5),
      }, { sessionId: session.id, channel: session.channel, severity: "warn" });
    }
  }

  // Artifact verification (orchestration.verifyArtifacts): open every file this turn
  // produced and check it is actually well-formed, rebuilding it when it is not.
  //
  // Runs LAST deliberately. The probes above that could catch this live inside the QA
  // delivery gate, which is a no-op without a plan carrying acceptance criteria — so an
  // ordinary "give me a PDF" turn shipped its file unopened. And the caveat has to be
  // appended after every guard that can REPLACE finalResponse (the consistency gate, the
  // redaction rescan), or an upstream rewrite would silently drop the warning while the
  // broken file still shipped.
  const verification = await runArtifactVerificationGate({
    session,
    signal,
    toolContext,
    collectTurnArtifactAttachments: ctx.collectTurnArtifactAttachments,
    incrementDelegationCount: ctx.incrementDelegationCount,
  });
  if (ctx.scorecardSignals) {
    ctx.scorecardSignals.artifactVerificationStatus = verification.status;
  }
  if (verification.status === "fail") {
    finalResponse = notedBeside(finalResponse, {
      de: `⚠️ **Die Datei hat die automatische Prüfung nicht bestanden.** ${verification.failures} Sie ist gespeichert, lässt sich aber vielleicht nicht öffnen. Auf Wunsch baue ich sie neu.`,
      en: `⚠️ **The file did not pass the automated check.** ${verification.failures} It is saved but may not open correctly. I can rebuild it if you like.`,
    }, userMessage) ?? finalResponse + buildFailureCaveat(verification.failures);
    guardrailEvents.push({ type: "guardrail_flagged", details: "artifact_verification_failed" });
    logAudit("guardrail_flagged", {
      type: "artifact_verification_failed",
      failures: verification.failures,
      repairAttempts: verification.repairAttempts,
      probedCount: verification.probedCount,
    }, { sessionId: session.id, channel: session.channel, severity: "error" });
  } else if (verification.status === "repaired") {
    guardrailEvents.push({ type: "guardrail_flagged", details: "artifact_verification_repaired" });
  } else if (verification.status === "unverifiable" && verification.failures) {
    finalResponse = notedBeside(finalResponse, {
      de: `⚠️ **Die Datei ließ sich nicht prüfen.** ${verification.failures} Öffne sie bitte und sieh nach, ob sie so ist, wie du sie erwartest.`,
      en: `⚠️ **The file could not be checked.** ${verification.failures} Please open it to confirm it is what you expect.`,
    }, userMessage) ?? finalResponse + buildUnverifiableCaveat(verification.failures);
    guardrailEvents.push({ type: "guardrail_flagged", details: "artifact_verification_unverifiable" });
  }

  return finalResponse;
}
