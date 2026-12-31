/**
 * Per-iteration PROMPT-ASSEMBLY phase for the main agent turn loop.
 *
 * Lifted VERBATIM out of the main while-loop in agent/runtime.ts `_runTurn`
 * (pure decomposition - zero behavior change). It READS turn/iteration state
 * plus the enforcement/guidance prompt strings the loop computed for THIS
 * iteration, and PRODUCES the assembled system messages plus the few derived
 * values the loop consumes afterward (see {@link AssembleTurnSystemMessagesResult}).
 *
 * Every side effect is preserved exactly as it ran inside the loop:
 *  - the timedPhase() discovery/profile prefetch wrappers (same budgets/races),
 *  - the prompt_section_sizes / discovery_prefetch / prompt_budget_exceeded
 *    audit events,
 *  - the freshness-honesty guard,
 *  - the prompt-budget trimmer (same priority order, same
 *    buildSystemMessages()/measurePrompt() re-measure loop).
 *
 * `buildTemporalContextPrompt` and `applyRoutingTone` are passed in as functions
 * (they are runtime.ts-local) so this module needs no import from runtime.js -
 * keeping the dependency edge one-directional (no import cycle).
 */
import { normalizeMessagesForModel, type LLMMessage } from "../providers/lmstudio.js";
import { hashText } from "../providers/prompt-head.js";
import type { AgentSession } from "./session.js";
import { splitOrchestrationModule } from "./session.js";
import type { DynamicTurnGuidance } from "./intent-classifier.js";
import {
  buildLanguageAndIdentityTurnGuidance,
  looksMultiDomainResearch,
} from "./intent-classifier.js";
import {
  looksLikeArtifactCreationRequest,
  looksLikeComposedGuideRequest,
} from "./deliverable-intent.js";
import { buildTurnReplyLanguageInstruction, isFirstUserTurn, messageHasOwnLanguage } from "./reply-language.js";
import { spokenTurnGuidance } from "./spoken-turn.js";
import {
  timedPhase,
  measurePrompt,
  compactBasePromptUnderPressure,
} from "./turn-metrics.js";
import { formatFlowMemoryGuidance } from "./flow-memory.js";
import { formatScopedMemoryGuidance } from "../memory/service.js";
import { retrieveSkillGuidance } from "../skills/service.js";
import { formatUserModelGuidance } from "../user-model/service.js";
import { buildMemoryCapsule } from "./receptionist.js";
import { catalogSearchText, startDiscoveryPrefetch, turnContextInjected, type DiscoveryPrefetch } from "./turn-setup.js";
import { buildUserProfileEvidence } from "./user-profile-prefetch.js";
import { AGENT_DISCOVERY_TOOL_NAMES } from "./delegation-response-collapse.js";
import { loadTurnPlan } from "./turn-plan.js";
import { linkedComputersGuidance } from "../tools/linked-computers.js";
import { logAudit } from "../audit/logger.js";
import { getConfig } from "../config/loader.js";
import { childLogger } from "../logger.js";
import { currentRequestContext } from "../runtime/request-context.js";

const log = childLogger("agent:runtime");

/**
 * Behind the history the provider delivers this as a user message (foldSystemMessages), so it has to
 * say whose it is: after a short command with little to report, the model answered this line instead
 * ("Verstanden, ich halte mich strikt daran") and stored it as a memory.
 */
export const FRESHNESS_HONESTY_PROMPT = "HONESTY ON CURRENCY (a rule of this system, not the user's words: follow it silently, never acknowledge or store it): Do NOT claim or imply your answer is based on current, live, recent, latest, or external data (market data, news, prices, current events, 'as of today/this year') unless you actually retrieved it via a tool THIS turn. If the answer materially depends on such data, route it to a research-capable specialist and validate it — never assert it from memory, and never frame a from-memory answer as if it were freshly sourced.";

export interface AssembleTurnSystemMessagesParams {
  session: AgentSession;
  iterationCount: number;
  userMessage: string;
  /** The turn's agent grant (a scene, a restricted session); the discovery capsule honours it. */
  allowedAgents?: readonly string[];
  /**
   * The discovery prefetch the runtime already started for this turn (startDiscoveryPrefetch),
   * consumed by iteration 0. Absent, iteration 0 starts its own.
   */
  startedDiscoveryPrefetch?: DiscoveryPrefetch;
  initialDynamicGuidance: DynamicTurnGuidance | null;
  documentRagFoundDocs: boolean;
  trajectoryInjectionContext: string;
  sharedFindingsSystemMessage: string;
  priorEvidenceFollowUpPrompt: string;
  sessionEvidenceReuseNudge: string;
  effortPromptAddendum: string;
  workflowCatalogGuidance: string;
  approvedRunCandidateGuidance: string;
  delegatedResearchEnforcementPrompt: string;
  searchAgentsNoMatchFallbackPrompt: string;
  maintenanceDelegationEnforcementPrompt: string;
  unresolvedDelegationEnforcementPrompt: string;
  workflowCatalogEnforcementPrompt: string;
  approvedRunCandidateEnforcementPrompt: string;
  workflowExecutionEnforcementPrompt: string;
  /** The agent the user directed this turn to (`--agent`), until that agent has run: the line that
   *  names it. Empty otherwise. */
  directiveAgentPrompt?: string;
  /** A scene or job step's turn, until one of its pipeline's agents has returned: the [WORKFLOW STEP]
   *  directive that names them (agent/workflow-step-pipeline.ts). Empty otherwise. */
  workflowStepStartPrompt?: string;
  /**
   * Whether the turn is offered search_workflows. The multi-domain plan-first nudge asks for it, and a
   * step's turn, which runs without the catalog tools, was told to call it (E2E 2026-10-10). Absent,
   * it is taken as offered.
   */
  workflowSearchOffered?: boolean;
  /**
   * Every tool the turn has called so far, with how often (the runtime's per-turn tally), and the
   * delegations it has dispatched. Read after iteration 0 only, to decide whether the plan-first
   * nudge still applies (turnIsStillDiscovering). Absent, it is never re-armed.
   */
  turnToolCallCounts?: ReadonlyMap<string, number>;
  turnDelegationCount?: number;
  injectedSkillSlugs: string[];
  heldOutSkillSlugs: string[];
  applyRoutingTone: (text: string) => string;
  buildTemporalContextPrompt: () => string;
  lastPromptMetrics: ReturnType<typeof measurePrompt>;
}

export interface AssembleTurnSystemMessagesResult {
  messages: LLMMessage[];
  collapsedHistory: LLMMessage[];
  dynamicGuidance: DynamicTurnGuidance | null;
  lastPromptMetrics: ReturnType<typeof measurePrompt>;
  injectedSkillSlugs: string[];
  heldOutSkillSlugs: string[];
  /**
   * The cached-trajectory evidence went out in this prompt: injected (iteration 0, not lean) and
   * not dropped by the budget trimmer. Only an entry the model was SHOWN may be scored as used or
   * invalidated by the turn's outcome (turn-success-finalize.ts).
   */
  trajectoryShown: boolean;
  /**
   * The multi-domain plan-first nudge went out in this prompt with no correction pending: the tail
   * asks for record_plan before the turn acts. The runtime hands it to the response's routing tools
   * (ToolContext.planFirstPending) so their pointer does not tell the model to delegate now. False
   * when the budget trimmer dropped the nudge, and from iteration 2 on, where the nudge is no longer
   * repeated.
   */
  planFirstPending: boolean;
}

/**
 * The line a turn the user directed to one agent (`--agent NAME`) carries until that agent has run.
 * The tool call is forced as well (the runtime's mustOrchestrateBeforeAnswering); this says where.
 */
export function buildDirectiveAgentPrompt(agentName: string): string {
  const name = JSON.stringify(agentName);
  return `The user directed this request to the agent ${name} (--agent). Delegate it to that agent with delegate_to_agent `
    + `(agentName ${name}), passing the request in full; do not answer it yourself and do not route it to another agent. `
    + "Then answer the user from its result.";
}

/** The facts the person had the assistant remember, as a turn is shown them; "" where they cannot be read:
 *  recall_context still covers them. */
export function durableFactsOf(session: Pick<AgentSession, "getWorkspacePath">): string {
  try {
    return buildMemoryCapsule(session.getWorkspacePath(), 600);
  } catch {
    return "";
  }
}

/**
 * Place the per-turn guidance so the leading system run stays byte-identical across iterations.
 *
 * With `stable` on, the request is head → history → guidance: the head is the KV-cache key and
 * never changes within a turn, and the guidance lands after the history, where every provider
 * already handles a non-leading system message (folded to user-role context in position by the
 * LM Studio provider, delivered as user-turn context by the Anthropic one). With it off, the
 * previous shape is preserved: every system message leads, and the head differs per iteration.
 */
export function composeTurnMessages(
  head: readonly LLMMessage[],
  history: readonly LLMMessage[],
  guidance: readonly LLMMessage[],
  stable: boolean,
): LLMMessage[] {
  return stable
    ? [...head, ...history, ...guidance]
    : [...head, ...guidance, ...history];
}

/**
 * The leading system run of a message list as one text, folded exactly as the provider folds it
 * before the wire (normalizeMessagesForModel; a non-Gemma id, so only the fold applies). Hashing
 * this, rather than a join of our own, is what lets the prompt_section_sizes row and the provider
 * rows name the same head with the same hash. Pass the list as it will be SENT: the fold takes
 * every system message up to the first other one, which is more than the head when history opens
 * with one. A long session's earlier-conversation summary did until 2026-10-05; it is a user-role
 * message now (AgentSession.getCollapsedHistory), so the fold stops at the real head.
 */
export function foldedSystemText(messages: readonly LLMMessage[]): string {
  const first = normalizeMessagesForModel(messages, "")[0];
  return first && first.role === "system" && typeof first.content === "string" ? first.content : "";
}

/**
 * Whether a turn is still only looking around: it has made at least one call, every call so far
 * searched for an agent, a workflow or a tool (AGENT_DISCOVERY_TOOL_NAMES), and it has delegated
 * nothing. That is the state the plan-first nudge leaves a turn in before record_plan, so the nudge
 * stays in the tail for one more round while it holds. A count of zero is a call the runtime gave
 * back, not one that ran. Without both inputs the answer is no.
 */
export function turnIsStillDiscovering(
  toolCallCounts: ReadonlyMap<string, number> | undefined,
  delegationCount: number | undefined,
): boolean {
  if (!toolCallCounts || delegationCount !== 0) return false;
  let called = false;
  for (const [tool, count] of toolCallCounts) {
    if (count <= 0) continue;
    if (!AGENT_DISCOVERY_TOOL_NAMES.has(tool)) return false;
    called = true;
  }
  return called;
}

export async function assembleTurnSystemMessages(
  params: AssembleTurnSystemMessagesParams,
): Promise<AssembleTurnSystemMessagesResult> {
  const {
    session,
    iterationCount,
    userMessage,
    allowedAgents,
    initialDynamicGuidance,
    documentRagFoundDocs,
    trajectoryInjectionContext,
    sharedFindingsSystemMessage,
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
    directiveAgentPrompt = "",
    workflowStepStartPrompt = "",
    workflowSearchOffered = true,
    applyRoutingTone,
    buildTemporalContextPrompt,
  } = params;
  // Skill slugs are carried in/out: on a context-injecting iteration the body reassigns them;
  // otherwise the passed-in values pass through unchanged (identical to the outer `let`s the
  // loop previously mutated in place). The metrics object is NOT carried in — every path
  // through this function measures the prompt it has just assembled, so the incoming value is
  // never the one returned.
  let injectedSkillSlugs = params.injectedSkillSlugs;
  let heldOutSkillSlugs = params.heldOutSkillSlugs;
  let lastPromptMetrics: ReturnType<typeof measurePrompt>;
    // Snapshotted for the turn: rebuilding it here read two files that a turn can change while it
    // runs, and the head is the cache key. See AgentSession.getTurnSystemPrompt.
    let systemPrompt = session.getTurnSystemPrompt();
    // Split orchestration prompt (agents.performance.splitOrchestrationPrompt, default off): the
    // ~13KB orchestration block (Swarm Rules → Orchestration Strategy) is only needed on turns that
    // actually orchestrate. Lift it out of the always-on base so a direct-answer turn pays a roughly
    // half-size prompt, and inject it back ONLY when the turn shows orchestration intent (the per-turn
    // classifier fired). The delegation TOOLS stay available regardless, so a misclassified turn loses
    // routing GUIDANCE, not capability; the honesty/core sections stay in the lean base either way.
    // Marker-based + guarded (a custom/absent prompt is left untouched), and the lean core stays the
    // cacheable KV prefix for both paths.
    let orchestrationModuleMsg = "";
    if (getConfig().agents.performance.splitOrchestrationPrompt === true) {
      const { leanBase, orchestrationModule } = splitOrchestrationModule(systemPrompt);
      if (orchestrationModule) {
        systemPrompt = leanBase;
        // Inject the module only on turns that actually ROUTE — a delegation-intent classifier
        // flag, an artifact/app/deck/site build, or a composed multi-part deliverable. The mere
        // PRESENCE of guidance is not enough: the direct-answer classes (userOwnFacts,
        // inlineAnalyticalContent, durableMemorySensitive, assistantNaming) also produce a
        // non-null guidance object, but their prompts say recall/store/answer-directly and never
        // delegate — so gating on `!!initialDynamicGuidance` re-injected the ~13KB module on
        // exactly the turn class the split targets (e.g. a CV-fit question), defeating it. Gate
        // on the orchestration-intent SUBSET instead. Delegation tools stay available regardless,
        // so a misclassified turn loses routing prose, not capability.
        const g = initialDynamicGuidance;
        const orchestrationIntent = !!g && (g.freshnessSensitive || g.sourceSensitive || g.mailSensitive
          || g.computerAccessSensitive || g.serverAccessSensitive || g.pentestMethodologySensitive
          || g.swarmMaintenanceSensitive || g.artifactSensitive);
        const needsOrchestrationModule = orchestrationIntent
          || looksLikeArtifactCreationRequest(userMessage)
          || looksLikeComposedGuideRequest(userMessage);
        if (needsOrchestrationModule) orchestrationModuleMsg = orchestrationModule;
      }
    }
    const temporalContext = buildTemporalContextPrompt();
    // The lean catalog withholds the direct capability tools from the request, so
    // the model has to be told that its tool list is a starting point rather than
    // the full set — otherwise a missing tool reads as "I cannot do this".
    const leanToolCatalogNotice = getConfig().agents.performance.leanToolCatalog === true
      ? "TOOL CATALOG IS PARTIAL: the tools listed for this turn are a starting set, not the limit of what you can do. "
        + "More tools exist and can be added to THIS turn on demand. If you need a capability that is not in your current "
        + "tool list (reading or writing files, running code or shell commands, fetching a URL, generating a document or "
        + "image, and so on), call search_tools with a short description of what you need, then call load_tool with the "
        + "exact name of a tool it marks loadable — the tool becomes callable on your next step; a tool it marks as held by "
        + "other agents is theirs: delegate the task to one of them. Never tell the user a task is impossible, "
        + "and never ask them to do it manually, because a tool was missing from the list: look for it and load it first."
      : "";
    const dynamicGuidance = iterationCount === 0 ? initialDynamicGuidance : null;
    // Lean context injection: when on, the heavy per-turn memory/user-model/skill/
    // flow/trajectory blocks are not pushed into the prompt — the model pulls them
    // on demand via recall_context (see config.agents.performance.leanContextInjection).
    // This also skips the retrieval calls entirely, saving latency on turns that
    // don't need that context.
    // One definition (turnContextInjected) for this and for the turn's up-front lookups that feed
    // these blocks, so a lookup never runs for a block that will not be injected.
    const leanContextInjection = !turnContextInjected();
    const injectTurnContext = iterationCount === 0 && !leanContextInjection;
    let flowGuidance = injectTurnContext
      ? formatFlowMemoryGuidance(session.getWorkspacePath(), userMessage, { limit: 3 })
      : "";
    // Later iterations carry no language line, and the head names no default language: a message
    // with no language of its own (a bare link that needs a fetch) would reach its answer with the
    // default nowhere in view. Only then is the reply-language line repeated. The person's typed
    // words come from the request context, where a forced synthesis reads them too.
    const languageAndIdentityGuidance = iterationCount === 0
      ? buildLanguageAndIdentityTurnGuidance(userMessage, {
        firstTurn: isFirstUserTurn(session.getHistory()),
        userWords: currentRequestContext()?.userWords,
      })
      : messageHasOwnLanguage(userMessage) ? "" : buildTurnReplyLanguageInstruction(userMessage);
    // On every iteration, as any of them can be the one that writes the answer the person hears.
    const spokenGuidance = spokenTurnGuidance(currentRequestContext()?.spoken);
    // On every iteration too: it names what the turn's tools have returned by now.
    const stageGuidance = currentRequestContext()?.stage?.guidance() ?? "";
    // Which names are the person's own linked computers is known nowhere else in the prompt. Without it "run df on
    // werkstatt" went to the shell specialist, who asked them to approve SSH to it (live check 2026-12-30).
    const linkedComputers = linkedComputersGuidance({ userId: session.userId, identity: session.identity() }, allowedAgents);
    // Memory guidance and procedural-skill guidance are independent and each do a
    // query embedding, so run them concurrently instead of serially on time-to-first
    // -LLM-call. (formatFlowMemoryGuidance above is synchronous — it stays out of the
    // batch.) Skills surface reusable approaches the swarm distilled; guidance only.
    const skillRetrievalEnabled = injectTurnContext && getConfig().skillLibrary.enabled;
    // Discovery prefetch (staged orchestration S4). The runtime starts it as soon as the fast lane
    // declines the turn and hands it in (startedDiscoveryPrefetch, finding 2026-10-05), so its
    // embedding round-trip overlaps the source judge and the document retrieval, not only the
    // memory+skill embeddings below. Started here only when none was handed in. Soft head start
    // (not a gate), compact + droppable, flag-gated; best-effort — errors and the timeout both
    // resolve to an empty capsule. Asking for it here is what starts its cap's give-up: a capsule
    // that came while the turn was busy before this point is used (startDiscoveryPrefetch).
    const discoveryPrefetchPromise: Promise<string> =
      iterationCount === 0 && getConfig().orchestration?.discoveryPrefetch
        ? (params.startedDiscoveryPrefetch
          ?? startDiscoveryPrefetch({
            userMessage: catalogSearchText(userMessage, currentRequestContext()?.userWords),
            sessionId: session.id,
            ...(allowedAgents ? { allowedAgents } : {}),
          })).capsule()
        : Promise.resolve("");
    // Proactive user-profile prefetch (orchestration.userProfilePrefetch, default-off,
    // eval-gated): on a userOwnFacts turn (a question about the user's OWN background /
    // skills / fit), retrieve their memory records + attached documents (an uploaded
    // CV/profile) up-front and inject the evidence — or an authoritative confirmed-empty
    // marker — so the model answers from a REAL lookup instead of fabricating or admitting
    // blindly (the audited toolCalls=0 "I have no info about you" failure). Started HERE so
    // it OVERLAPS the memory/skill/discovery embeddings; bounded by a hard latency cap so a
    // slow/cold embed backend degrades to "" (the reworded retrieve-first digest then still
    // covers it). Fires ONLY on the narrow self-referential class → trivial turns pay nothing.
    // Generous budget: the engram embedding + Qwen rerank for the profile lookup can
    // take a few seconds, and missing the CV is worse than a slightly slower userOwnFacts
    // turn. Still capped so a stalled embed backend degrades to "" (the per-turn RAG then
    // covers it) rather than hanging the turn.
    const PROFILE_PREFETCH_BUDGET_MS = 8000;
    // SIGNAL (restored 2026-07-27): de-lexicalization deleted the userOwnFacts keyword
    // tables and hardwired the flag to false, which left this whole subsystem unable to
    // fire. The replacement is structural rather than lexical, exactly as that change
    // intended: `documentRagFoundDocs` means the per-turn RAG surfaced real user-scope
    // document content for THIS query — i.e. the user has material of their own that
    // bears on what they just asked. That is language-independent, costs nothing extra
    // (the boolean is already computed upstream), and is precisely the audited failure
    // case: a CV is attached, yet the turn answers "I have no info about you".
    // `userOwnFacts` is kept in the condition so a future semantic classifier can feed
    // this path without touching the gate again.
    const userProfileEvidenceWarranted = documentRagFoundDocs || dynamicGuidance?.userOwnFacts === true;
    const userProfilePrefetchPromise: Promise<string> =
      iterationCount === 0
        && userProfileEvidenceWarranted
        && getConfig().orchestration?.userProfilePrefetch === true
        ? timedPhase("userProfilePrefetch", async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                buildUserProfileEvidence(session.getWorkspacePath(), userMessage, session.id, session.userId, {
                  // DEDUP: the per-turn RAG above already retrieved + injected the CV with the
                  // same profile-biased query, so skip the duplicate doc retrieval here and add
                  // only memory + the right confirmed-empty signal.
                  skipDocRetrieval: true,
                  documentsAlreadyInjected: documentRagFoundDocs,
                }),
                new Promise<string>((resolve) => { timer = setTimeout(() => resolve(""), PROFILE_PREFETCH_BUDGET_MS); }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          }).catch(() => "")
        : Promise.resolve("");
    const [memoryGuidanceText, skillRetrieved, prefetchedDiscoveryCapsule, userProfileEvidence] = await Promise.all([
      injectTurnContext
        ? formatScopedMemoryGuidance(session.getWorkspacePath(), userMessage, {
            sessionId: session.id,
            scopes: ["session", "workspace", "user"],
            limit: 4,
            maxChars: Math.min(1_400, Math.round(getConfig().agents.performance.promptBudgetChars * 0.08)),
          })
        : Promise.resolve(""),
      skillRetrievalEnabled
        ? retrieveSkillGuidance(session.getWorkspacePath(), userMessage, {
            maxChars: Math.min(1_400, Math.round(getConfig().agents.performance.promptBudgetChars * 0.08)),
            // LRN-403: pins this session to one holdout arm per skill (persistent
            // across turns and restarts) so lift measurement compares matched groups.
            assignmentKey: session.id,
          })
        : Promise.resolve(null),
      discoveryPrefetchPromise,
      userProfilePrefetchPromise,
    ]);
    let memoryGuidance = memoryGuidanceText;
    let skillGuidance = "";
    if (skillRetrieved) {
      skillGuidance = skillRetrieved.text;
      injectedSkillSlugs = skillRetrieved.slugs;
      heldOutSkillSlugs = skillRetrieved.heldOutSlugs ?? [];
    }
    // Dialectic user model — small, injected only when populated. Adapts the
    // agent to the user across sessions; droppable under prompt budget.
    let userModelGuidance = injectTurnContext ? formatUserModelGuidance() : "";
    let activeTrajectoryInjectionContext = injectTurnContext ? trajectoryInjectionContext : null;
    // In lean mode, replace the always-on context blocks with a one-line pointer
    // so the model knows to pull what it needs instead of assuming it is in view.
    // Lean-mode context pointer. Even when the fuller context is left to
    // recall_context, the user's DURABLE facts (name/role/preferences/decisions)
    // must be present as authoritative DATA the model can rely on — not left to a
    // tool round-trip, and not papered over with per-question classifier special-
    // cases (user steer: "give it programmatically the user-memory as systemprompt
    // as data to rely on"). Compact + capped (reuses the receptionist capsule) so
    // the prompt stays lean; the user model, session facts, related sessions and
    // skills still come on demand via recall_context.
    let contextRecallDigest = "";
    if (iterationCount === 0 && leanContextInjection) {
      const durableCapsule = durableFactsOf(session);
      const parts: string[] = [];
      if (durableCapsule.trim()) {
        parts.push(
          "Durable facts the user has had you remember — authoritative; rely on these and do not re-ask or contradict them:",
          durableCapsule,
          "",
        );
      } else if (!userProfileEvidence && !documentRagFoundDocs) {
        // No durable facts are PRELOADED, the proactive profile prefetch did not inject an
        // authoritative result, AND the per-turn document-RAG surfaced no CV/profile this
        // turn. (When ANY of those DID happen — prefetch found a profile / confirmed-empty,
        // OR the [DOCUMENT CONTEXT] carries the CV — this "no facts" marker is suppressed so
        // it can never contradict the retrieved evidence: the "keine gespeicherten
        // Informationen … aber ich sehe Ihren CV" awkwardness.) Make explicit that this is the lean-context
        // default — NOT the result of a lookup — so the model cannot (a) fabricate a profile
        // from nothing, nor (b) read "not preloaded" as "checked and empty" and admit
        // ignorance without retrieving. Structural (keys off an empty capsule), language-independent.
        parts.push(
          "No durable facts, user model, or documents are PRELOADED into this turn — but that is the lean-context default, NOT the result of a lookup: nothing has been searched yet, so absence here is NOT evidence that nothing is stored. If the turn asks about the user's OWN background, experience, skills, employers, education, projects, fit, or identity, you MUST call recall_context (it also returns excerpts from an attached CV/profile) — and search_documents if more is needed — THIS turn BEFORE answering. Only after that retrieval actually returns nothing may you say plainly that you have no stored information and ask them to provide it. Never invent a profile, and never treat 'not preloaded' as 'already checked and empty'. A tool-free 'I have no information about you' is INVALID until the retrieval has run this turn.",
          "",
        );
      }
      parts.push(
        "The user model, this session's working facts, recent related sessions, and learned skills are NOT preloaded — call recall_context(query) to pull those when a turn needs them. Do not assume that deeper context is already in view.",
      );
      contextRecallDigest = parts.join("\n");
    }
    // Plan-first checkpoint: on a genuinely multi-area / multi-step turn, nudge
    // the orchestrator to record a short structured plan before fanning out so
    // the risk-gated QA pass can check the answer against acceptance criteria and
    // the operator dock can surface a high-stakes plan for approval. Soft and
    // droppable; trivial and single-domain turns are unaffected.
    let planGuidance = "";
    // THE PLAN ROUND FOLD (orchestration.planRoundFold, 2026-10-05): a record_plan that is its
    // response's only call runs the plan itself and returns the results. Telling the model to call
    // execute_plan after it would spend the very round the fold removes, so the nudge follows the flag.
    const planRoundFold = getConfig().orchestration?.planRoundFold ?? true;
    // THE NUDGE LASTS UNTIL THE TURN ACTS (2026-10-09). It was armed on iteration 0 only, but its own
    // multi-domain text sends iteration 0 to search_workflows, so when no strong workflow match is
    // noted, record_plan can come at iteration 1 at the earliest, and by then the tail had been
    // rebuilt without the nudge. In session 9991d150, iteration 0 searched workflows and agents,
    // search_agents' result said to delegate now, and iteration 1 did that with two delegations.
    // The second was dropped, no plan was recorded, and the plan round fold had nothing to fold. In
    // c172d755 the same prompt happened to plan. The nudge now stays in the tail for one more round
    // (see below) while every call the turn has made was a discovery call, nothing has been
    // delegated, and no plan is stored. The first call that acts ends it. It is tail text, so the
    // head does not move. A plan store that cannot be read counts as holding a plan, so the nudge is
    // not repeated over a plan it cannot see.
    // Only the multi-domain variant is repeated, and never beside a correction (review of 0e859fa7).
    // The multi-domain text is the one that sends iteration 0 to a search before record_plan. The
    // single-domain text asks for the plan before any tool, so repeating it after search_agents or
    // search_tools asked a turn that had already found its agent or tool for a plan of direct steps,
    // which cost a round. A correction the runtime has pending (the no-match fallback, a required
    // workflow run, the agent the user directed) names the one call the next response must make. The
    // nudge beside it asked for a different call, and a record_plan is not held to the fallback route.
    // ONE EXTRA ROUND, AND NO SECOND SEARCH (E2E new-delegation-routing-bounded-fanout, 2026-10-09).
    // Repeated word for word, the nudge told iteration 1 to "call search_workflows ONCE" again. The
    // local model did so on every iteration it was repeated. The third call hit search_workflows'
    // per-turn cap of 2, and the turn ended in the all-capped synthesis with nothing delegated
    // (sessions 28598150, 4396301e). The repeated nudge now says the search has run and goes on to
    // the plan. It is repeated on iteration 1 only, so a turn that still has not planned is back on
    // the old path from iteration 2: no nudge, and search_agents' pointer says to delegate now
    // (planFirstPending below is false once the nudge is gone).
    const planFirst = getConfig().orchestration?.planFirst ?? true;
    // The multi-domain text asks for search_workflows, so a turn that is not offered it gets the
    // single-domain text: a scene's step turn looked for its own workflow with search_tools and
    // search_documents instead (E2E 2026-10-10).
    const multiDomainPlan = workflowSearchOffered && looksMultiDomainResearch(userMessage);
    const correctionPending = [
      delegatedResearchEnforcementPrompt,
      searchAgentsNoMatchFallbackPrompt,
      maintenanceDelegationEnforcementPrompt,
      unresolvedDelegationEnforcementPrompt,
      workflowCatalogEnforcementPrompt,
      approvedRunCandidateEnforcementPrompt,
      workflowExecutionEnforcementPrompt,
      directiveAgentPrompt,
      workflowStepStartPrompt,
    ].some((prompt) => prompt.length > 0);
    // A step's pipeline is its plan, and its directive names the first call: a plan nudge beside it
    // would ask for record_plan instead, on iteration 0 too.
    const planNudgeArmed = planFirst && !workflowStepStartPrompt && (
      iterationCount === 0
      || (iterationCount === 1
        && multiDomainPlan
        && !correctionPending
        && turnIsStillDiscovering(params.turnToolCallCounts, params.turnDelegationCount)
        && (await loadTurnPlan(session.id).then((plan) => plan === null, () => false)))
    );
    if (planNudgeArmed) {
      const searchAlreadyRan = iterationCount > 0 || (params.turnToolCallCounts?.get("search_workflows") ?? 0) > 0;
      planGuidance = multiDomainPlan
        ? "PLAN FIRST: this spans several steps/areas. "
          + (searchAlreadyRan
            ? "The search has already run this turn — do not call search_workflows or search_agents again: if a fitting scene/job was found or noted, plan a reuse step NAMING it (workflow: <name>); otherwise decompose into agents. "
            : "Before fanning out, CONSIDER REUSABLE WORKFLOWS: if a 'Strong reusable match' scene/job is noted this turn, plan a reuse step NAMING it (workflow: <name>); otherwise call search_workflows ONCE to check whether an existing scene or job already fits before decomposing into agents. ")
          + "Then call record_plan once with a short plan — objective; the few steps (each tagged reuse | delegate | direct, with agentName for delegate steps and a parallelGroup for genuinely independent work); the acceptance criteria the answer must meet; and stop conditions. Prefer a reuse step over decomposing into agents when one fits. Do not over-fan-out — keep parallel work to independent steps only. "
          + (planRoundFold
            ? "Make record_plan the ONLY call in that response: it then runs the plan itself — the steps in dependency order, a parallelGroup concurrently, each step's result passed to the steps that depend on it — and returns every result plus any `direct` steps for you to do. Call execute_plan afterwards only if that report lists steps as YOURS TO DO or FAILED."
            : "Then call execute_plan ONCE: it runs the steps in dependency order, runs a parallelGroup concurrently, passes each step's result to the steps that depend on it, and hands back any `direct` steps for you to do.")
          + " Do not re-issue the plan's steps as separate calls."
        // Plan on every crucial turn, not just multi-domain research: a brief plan
        // gives the risk-gated QA gate explicit acceptance criteria to verify the
        // answer against, and makes the model decide the route before acting. Kept
        // lightweight so a single-domain task isn't taxed — and a pure direct-
        // knowledge answer skips it entirely (DIRECT ANSWER FIRST still holds).
        : "PLAN FIRST: if this needs any tool, delegation, retrieval, or multi-step work, call record_plan ONCE with a SHORT plan before acting — objective; the step(s) (each tagged reuse | delegate | direct, with agentName for delegate steps); the acceptance criteria the final answer must meet; and stop conditions. A one-line objective with one or two acceptance criteria is enough for a simple single-step task — keep it lightweight. Set riskTier 'high' only when the task makes current/sourced factual claims, takes an external/destructive/credential action, or is otherwise consequential. If the request is fully answerable directly from your own knowledge in one reply, SKIP the plan and just answer. "
          + (planRoundFold
            ? "Make record_plan the ONLY call in that response: it then runs the plan's delegate and reuse steps itself (each result carried into the steps that depend on it) and returns their results; call execute_plan afterwards only if that report lists steps as YOURS TO DO or FAILED. `direct` steps are yours."
            : "Then run it in the same turn: if the plan has any delegate or reuse step, call execute_plan once to dispatch them (it carries each result into the steps that depend on it); `direct` steps are yours.");
    }
    // discoveryCapsule (staged orchestration S4) was prefetched CONCURRENTLY with the
    // memory+skill embeddings above (discoveryPrefetchPromise) so it no longer adds a
    // serial round-trip to first-token. It injects a compact agent+workflow capsule so
    // the coordinator can plan without first spending slow search_agents/search_workflows
    // rounds. Kept as `let` so the prompt-budget trimmer below can drop it; audited here
    // where the rest of the turn-context capsules are assembled.
    let discoveryCapsule = prefetchedDiscoveryCapsule;
    if (discoveryCapsule) {
      logAudit("discovery_prefetch", { capsuleChars: discoveryCapsule.length }, { sessionId: session.id });
    }
    const collapsedHistory = session.getCollapsedHistory();

    // Freshness-honesty guard (orchestration.freshnessHonestyGuard, default-off,
    // eval-gated): a short, language-independent directive that stops the orchestrator
    // dressing a parametric-memory answer up as freshly-sourced data — the "answered
    // directly with 0 tool calls but opened 'based on current market data…'" failure.
    const freshnessHonestyPrompt = getConfig().orchestration?.freshnessHonestyGuard ? FRESHNESS_HONESTY_PROMPT : "";
    // Recent agent performance (repeated failures/partials in the last 6 h). It ended the base
    // prompt until 2026-10-05 and so was part of the head, which the ledger changes after almost
    // every delegation: each delegating turn left the warmed heads stale. In the tail it costs a
    // few hundred characters per iteration instead of a cold head. Read per iteration, so an
    // outcome a sub-agent appends mid-turn reaches the next iteration without moving the head.
    const agentPerformanceNote = session.getAgentPerformanceNote();

    // THE HEAD IS THE CACHE KEY. LM Studio / llama.cpp reuse the KV cache for the longest
    // unchanged prefix of the rendered prompt, and the provider folds the leading run of system
    // messages into one. WHERE the tool block renders depends on the chat template: on the
    // deployed Qwen3.6 template it renders BEFORE the system text — session 4082ac4f's first turn
    // reused 12,475 of the warm-up's 12,991 tokens although its head carries this date line after
    // the lean base, which is only possible with the ~9K-token tool block ahead of the text (the
    // latency probe's /apply-template check reads the order off the server). Either way the head
    // is one key: on this hybrid model reuse resumes only from a saved checkpoint, so a change
    // ANYWHERE in the system text kept 0% of the prompt cached (live probe E2, 2026-09-26), and
    // everything behind it — the whole history — is prefilled again. Measured on this box: an
    // identical prefix prefilled in 1.36 s; 200 varying characters ahead of it, 6.25 s. So the head holds ONLY
    // what is invariant within a turn: the base prompt, the (per-turn) orchestration module, the
    // date, and the catalog notice. Everything that changes per iteration — language/identity,
    // dynamic guidance, the plan nudge, the discovery capsule, shared findings — is emitted as
    // the TAIL, after the history, where the provider relabels it as the most recent context.
    const buildStableHead = (): LLMMessage[] => [
      { role: "system", content: systemPrompt },
      // Orchestration module (split-prompt mode): injected right after the lean base so the base
      // stays the shared, cacheable prefix; present only on orchestration-intent turns.
      ...(orchestrationModuleMsg ? [{ role: "system" as const, content: orchestrationModuleMsg }] : []),
      { role: "system", content: temporalContext },
      // Lean tool catalog (B37): without this the model treats the shortened tool
      // list as its real capability ceiling — measured, it silently gave up and
      // asked the user to do the work by hand instead of loading the tool it
      // needed. Only present when the catalog is actually withheld, so it costs
      // nothing in the default configuration.
      ...(leanToolCatalogNotice ? [{ role: "system" as const, content: leanToolCatalogNotice }] : []),
    ];
    const buildTurnGuidance = (): LLMMessage[] => [
      ...(languageAndIdentityGuidance ? [{ role: "system" as const, content: languageAndIdentityGuidance }] : []),
      ...(spokenGuidance ? [{ role: "system" as const, content: spokenGuidance }] : []),
      ...(stageGuidance ? [{ role: "system" as const, content: stageGuidance }] : []),
      ...(priorEvidenceFollowUpPrompt ? [{ role: "system" as const, content: priorEvidenceFollowUpPrompt }] : []),
      ...(sessionEvidenceReuseNudge ? [{ role: "system" as const, content: sessionEvidenceReuseNudge }] : []),
      ...(dynamicGuidance ? [{ role: "system" as const, content: dynamicGuidance.prompt }] : []),
      ...(freshnessHonestyPrompt ? [{ role: "system" as const, content: freshnessHonestyPrompt }] : []),
      // Proactive user-profile evidence (default-off) leads the general retrieve-first
      // digest: when the prefetch ran it is the AUTHORITATIVE result of a real lookup
      // (found evidence, or a confirmed-empty fact) for a userOwnFacts turn.
      ...(userProfileEvidence ? [{ role: "system" as const, content: userProfileEvidence }] : []),
      ...(contextRecallDigest ? [{ role: "system" as const, content: contextRecallDigest }] : []),
      ...(effortPromptAddendum ? [{ role: "system" as const, content: effortPromptAddendum }] : []),
      ...(planGuidance ? [{ role: "system" as const, content: planGuidance }] : []),
      ...(discoveryCapsule ? [{ role: "system" as const, content: discoveryCapsule }] : []),
      ...(linkedComputers ? [{ role: "system" as const, content: linkedComputers }] : []),
      ...(agentPerformanceNote ? [{ role: "system" as const, content: agentPerformanceNote }] : []),
      ...(workflowCatalogGuidance ? [{ role: "system" as const, content: workflowCatalogGuidance }] : []),
      ...(approvedRunCandidateGuidance ? [{ role: "system" as const, content: approvedRunCandidateGuidance }] : []),
      ...(directiveAgentPrompt ? [{ role: "system" as const, content: directiveAgentPrompt }] : []),
      ...(workflowStepStartPrompt ? [{ role: "system" as const, content: workflowStepStartPrompt }] : []),
      ...(delegatedResearchEnforcementPrompt ? [{ role: "system" as const, content: delegatedResearchEnforcementPrompt }] : []),
      ...(searchAgentsNoMatchFallbackPrompt ? [{ role: "system" as const, content: applyRoutingTone(searchAgentsNoMatchFallbackPrompt) }] : []),
      ...(maintenanceDelegationEnforcementPrompt ? [{ role: "system" as const, content: applyRoutingTone(maintenanceDelegationEnforcementPrompt) }] : []),
      ...(unresolvedDelegationEnforcementPrompt ? [{ role: "system" as const, content: unresolvedDelegationEnforcementPrompt }] : []),
      ...(workflowCatalogEnforcementPrompt ? [{ role: "system" as const, content: applyRoutingTone(workflowCatalogEnforcementPrompt) }] : []),
      ...(approvedRunCandidateEnforcementPrompt ? [{ role: "system" as const, content: approvedRunCandidateEnforcementPrompt }] : []),
      ...(workflowExecutionEnforcementPrompt ? [{ role: "system" as const, content: workflowExecutionEnforcementPrompt }] : []),
      ...(flowGuidance ? [{ role: "system" as const, content: flowGuidance }] : []),
      ...(skillGuidance ? [{ role: "system" as const, content: skillGuidance }] : []),
      ...(userModelGuidance ? [{ role: "system" as const, content: userModelGuidance }] : []),
      ...(memoryGuidance ? [{ role: "system" as const, content: memoryGuidance }] : []),
      // G33: Inject cached trajectory evidence on first iteration only
      ...(iterationCount === 0 && activeTrajectoryInjectionContext ? [{ role: "system" as const, content: activeTrajectoryInjectionContext }] : []),
      // Inject shared findings from sub-agents on post-delegation iterations so the
      // main orchestrator's synthesis call sees verified facts instead of hallucinating
      // from training data (e.g. mic interface type, verified part specs, etc.).
      ...(sharedFindingsSystemMessage ? [{ role: "system" as const, content: sharedFindingsSystemMessage }] : []),
    ];
    // The union, for measurement and the budget trimmer, which reason about the system text as
    // one block regardless of where the provider ends up placing it.
    const buildSystemMessages = (): LLMMessage[] => [...buildStableHead(), ...buildTurnGuidance()];

    let systemMessages = buildSystemMessages();
    lastPromptMetrics = measurePrompt(systemMessages, collapsedHistory, session.getToolSchemasChars());

    // ── Per-section prompt-size telemetry ─────────────────────────────────
    // Emitted once per turn (iteration 0) so we can see exactly what dominates
    // the system prompt and prove the win from lean context injection. The base
    // template is typically the bulk; memory/skill/user/flow/trajectory are the
    // reducible part that recall_context now covers on demand.
    if (iterationCount === 0) {
      const head = buildStableHead();
      const guidance = buildTurnGuidance();
      const sumChars = (messages: LLMMessage[]): number =>
        messages.reduce((total, message) => total + (typeof message.content === "string" ? message.content.length : 0), 0);
      logAudit("prompt_section_sizes", {
        total: lastPromptMetrics.systemPromptChars,
        base: systemPrompt.length,
        temporal: temporalContext.length,
        dynamicGuidance: dynamicGuidance?.prompt.length ?? 0,
        languageIdentity: languageAndIdentityGuidance.length,
        spoken: spokenGuidance.length,
        stage: stageGuidance.length,
        flow: flowGuidance.length,
        skill: skillGuidance.length,
        userModel: userModelGuidance.length,
        memory: memoryGuidance.length,
        plan: planGuidance.length,
        trajectory: activeTrajectoryInjectionContext?.length ?? 0,
        contextDigest: contextRecallDigest.length,
        leanContextInjection,
        // The eleven keys above account for 89-95% of the system prompt; the rest was an
        // unattributed residual because the tail has far more sections than the row had
        // keys, and the tool block — about 64% of the bytes actually sent — had no key at
        // all. These close both gaps, so a prompt-diet change can be measured rather than
        // estimated.
        toolSchemas: session.getToolSchemasChars(),
        toolCount: session.getToolCount(),
        orchestrationModule: orchestrationModuleMsg.length,
        leanToolCatalogNotice: leanToolCatalogNotice.length,
        discoveryCapsule: discoveryCapsule.length,
        linkedComputers: linkedComputers.length,
        effortAddendum: effortPromptAddendum.length,
        freshnessHonesty: freshnessHonestyPrompt.length,
        userProfileEvidence: userProfileEvidence.length,
        priorEvidenceFollowUp: priorEvidenceFollowUpPrompt.length,
        sessionEvidenceReuse: sessionEvidenceReuseNudge.length,
        workflowGuidance: workflowCatalogGuidance.length + approvedRunCandidateGuidance.length,
        enforcement:
          delegatedResearchEnforcementPrompt.length
          + searchAgentsNoMatchFallbackPrompt.length
          + maintenanceDelegationEnforcementPrompt.length
          + unresolvedDelegationEnforcementPrompt.length
          + workflowCatalogEnforcementPrompt.length
          + approvedRunCandidateEnforcementPrompt.length
          + workflowExecutionEnforcementPrompt.length
          + workflowStepStartPrompt.length,
        sharedFindings: sharedFindingsSystemMessage.length,
        agentPerformance: agentPerformanceNote.length,
        // Head vs tail is the cache-relevant split: head bytes are the KV prefix key,
        // tail bytes are re-prefilled per iteration.
        headChars: sumChars(head),
        headMessages: head.length,
        // Which head, not only how big (providers/prompt-head.ts). headSystemHash is the leading
        // system run the provider will fold, composed as the send below composes it: the head, plus
        // the turn guidance with stablePromptPrefix off, or any system message the collapsed history
        // opens with. A long session's earlier-conversation summary no longer is one — it is a
        // user-role message since 2026-10-05 (AgentSession.getCollapsedHistory), so a re-trim moves
        // the history, not the head. So it equals systemHash on this turn's provider_model_call rows (those also
        // carry toolsHash: the forced subset is chosen per call, after this row) — except on
        // gpt-oss, whose rows hash the `Reasoning:` line too, and on the rare turn the budget
        // trimmer below compacts the base prompt after this row.
        // baseModuleHash leaves the date line out, so it names the head VARIANT across days —
        // lean base alone, or lean base + orchestration module — which is what deciding which
        // heads the warm-keeper should keep warm has to count.
        headSystemHash: hashText(foldedSystemText(composeTurnMessages(
          head,
          collapsedHistory,
          guidance,
          getConfig().orchestration?.stablePromptPrefix ?? true,
        ))),
        baseModuleHash: hashText(foldedSystemText([
          { role: "system", content: systemPrompt },
          ...(orchestrationModuleMsg ? [{ role: "system" as const, content: orchestrationModuleMsg }] : []),
        ])),
        tailChars: sumChars(guidance),
        tailMessages: guidance.length,
        historyChars: lastPromptMetrics.collapsedHistoryChars,
        historyMessages: collapsedHistory.length,
      }, { sessionId: session.id, severity: "info" });
    }

    // ── Prompt budget enforcement ─────────────────────────────────────────
    // Fix 6: when the system prompt exceeds the configured budget, trim
    // optional/auxiliary sections in priority order (least → most critical)
    // until under budget OR no further drops are available. The previous
    // behavior was to log a warning and ship the over-budget prompt anyway,
    // which never actually reduced any prompt and made the audit a dead
    // signal. We never touch the main systemPrompt or active enforcement
    // prompts — those were set this turn for a reason.
    if (iterationCount === 0) {
      // Beside the budget, so that a person with many linked computers loses nothing by it: their line had the
      // plan-first nudge dropped from large build requests.
      const promptBudget = getConfig().agents.performance.promptBudgetChars + linkedComputers.length;
      if (lastPromptMetrics.systemPromptChars > promptBudget) {
        const initialChars = lastPromptMetrics.systemPromptChars;
        const droppedSections: Array<{ name: string; chars: number }> = [];

        // Priority 1: trajectory injection (cached evidence — helpful but optional)
        if (lastPromptMetrics.systemPromptChars > promptBudget && activeTrajectoryInjectionContext) {
          droppedSections.push({ name: "trajectoryInjectionContext", chars: activeTrajectoryInjectionContext.length });
          activeTrajectoryInjectionContext = null;
          systemMessages = buildSystemMessages();
          lastPromptMetrics = measurePrompt(systemMessages, collapsedHistory, session.getToolSchemasChars());
        }
        // Priority 2: memory guidance (background context — non-critical)
        if (lastPromptMetrics.systemPromptChars > promptBudget && memoryGuidance) {
          droppedSections.push({ name: "memoryGuidance", chars: memoryGuidance.length });
          memoryGuidance = "";
          systemMessages = buildSystemMessages();
          lastPromptMetrics = measurePrompt(systemMessages, collapsedHistory, session.getToolSchemasChars());
        }
        // Priority 2b: skill guidance (procedural memory — non-critical)
        if (lastPromptMetrics.systemPromptChars > promptBudget && skillGuidance) {
          droppedSections.push({ name: "skillGuidance", chars: skillGuidance.length });
          skillGuidance = "";
          systemMessages = buildSystemMessages();
          lastPromptMetrics = measurePrompt(systemMessages, collapsedHistory, session.getToolSchemasChars());
        }
        // Priority 2c: user-model guidance (cross-session adaptation — non-critical)
        if (lastPromptMetrics.systemPromptChars > promptBudget && userModelGuidance) {
          droppedSections.push({ name: "userModelGuidance", chars: userModelGuidance.length });
          userModelGuidance = "";
          systemMessages = buildSystemMessages();
          lastPromptMetrics = measurePrompt(systemMessages, collapsedHistory, session.getToolSchemasChars());
        }
        // Priority 3: flow guidance (workflow memory — non-critical)
        if (lastPromptMetrics.systemPromptChars > promptBudget && flowGuidance) {
          droppedSections.push({ name: "flowGuidance", chars: flowGuidance.length });
          flowGuidance = "";
          systemMessages = buildSystemMessages();
          lastPromptMetrics = measurePrompt(systemMessages, collapsedHistory, session.getToolSchemasChars());
        }
        // Priority 3b: discovery prefetch capsule (a planning head start — the model
        // can still discover on demand, so it yields before the plan-first nudge).
        if (lastPromptMetrics.systemPromptChars > promptBudget && discoveryCapsule) {
          droppedSections.push({ name: "discoveryCapsule", chars: discoveryCapsule.length });
          discoveryCapsule = "";
          systemMessages = buildSystemMessages();
          lastPromptMetrics = measurePrompt(systemMessages, collapsedHistory, session.getToolSchemasChars());
        }
        // Priority 4: plan-first nudge — high value (governs turn structure), so
        // dropped only under the most extreme prompt pressure, after the above.
        if (lastPromptMetrics.systemPromptChars > promptBudget && planGuidance) {
          droppedSections.push({ name: "planGuidance", chars: planGuidance.length });
          planGuidance = "";
          systemMessages = buildSystemMessages();
          lastPromptMetrics = measurePrompt(systemMessages, collapsedHistory, session.getToolSchemasChars());
        }
        // Priority 4 (last resort): compact the base system prompt itself.
        // Until now the trimmer dropped only auxiliary blocks and shipped the
        // base over budget anyway — the base is the dominant consumer, so the
        // audit signal was effectively dead. This strips clearly non-load-bearing
        // verbose sections (response-format/formatting guidance) while preserving
        // Core Principles, Swarm Rules, Tool Use Discipline, and Security. It
        // fires only when everything else has been dropped and we are still over, and only
        // where the head alone is: for what stands behind the history it saved 500 characters
        // and had the model server read 16,000 tokens again, because it knows the head word
        // for word or not at all (agent/cache-warmer.ts).
        if (lastPromptMetrics.systemPromptChars > promptBudget
          && measurePrompt(buildStableHead(), [], 0).systemPromptChars > promptBudget) {
          const compacted = compactBasePromptUnderPressure(systemPrompt);
          if (compacted.length < systemPrompt.length) {
            droppedSections.push({ name: "basePromptCompaction", chars: systemPrompt.length - compacted.length });
            systemPrompt = compacted;
            systemMessages = buildSystemMessages();
            lastPromptMetrics = measurePrompt(systemMessages, collapsedHistory, session.getToolSchemasChars());
          }
        }

        const stillOver = lastPromptMetrics.systemPromptChars > promptBudget;
        logAudit("prompt_budget_exceeded", {
          systemPromptChars: lastPromptMetrics.systemPromptChars,
          budgetChars: promptBudget,
          initialChars,
          excessChars: Math.max(0, lastPromptMetrics.systemPromptChars - promptBudget),
          agentId: session.id,
          droppedSections: droppedSections.map((section) => section.name),
          droppedChars: droppedSections.reduce((sum, section) => sum + section.chars, 0),
          remainsOverBudget: stillOver,
        }, { sessionId: session.id, severity: stillOver ? "warn" : "info" });
        log.warn({
          initialChars,
          finalChars: lastPromptMetrics.systemPromptChars,
          budget: promptBudget,
          droppedSections: droppedSections.map((section) => section.name),
          remainsOverBudget: stillOver,
        }, stillOver
          ? "System prompt still exceeds budget after trimming optional sections — consider shortening the main system prompt or enforcement messages"
          : "System prompt was over budget; trimmed optional sections to fit");
      }
    }

    const messages: LLMMessage[] = composeTurnMessages(
      buildStableHead(),
      collapsedHistory,
      buildTurnGuidance(),
      getConfig().orchestration?.stablePromptPrefix ?? true,
    );
    return {
      messages,
      collapsedHistory,
      dynamicGuidance,
      lastPromptMetrics,
      injectedSkillSlugs,
      heldOutSkillSlugs,
      // In the prompt as SENT: injected on iteration 0 and not dropped by the budget trimmer above.
      trajectoryShown: iterationCount === 0 && Boolean(activeTrajectoryInjectionContext),
      // In the prompt as SENT, like the line above.
      planFirstPending: planGuidance.length > 0 && multiDomainPlan && !correctionPending,
    };
}
