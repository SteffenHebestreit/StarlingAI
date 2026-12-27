/**
 * What one tool call contributes to the turn.
 *
 * THE TURN LOOP HAS A TAIL. Every tool call the orchestrator makes updates turn-level state on its
 * way out: the delegation tally the honesty chain reads, the workflow-completed flag the
 * compliance guard reads, the per-tool budget the caps enforce, the wall-clock credit that keeps a
 * turn from being cut off while it waits for children. All of it lived inline in the loop, keyed on
 * the name of the tool the MODEL asked for.
 *
 * `execute_plan` dispatches tools underneath that loop, so none of it applied to a plan's steps —
 * and each missing piece had to be rediscovered one at a time. Three review rounds found seven of
 * them, in the same shape every round: one more thing the loop did that the plan path did not.
 *
 * So the tail is defined HERE, once, and both callers apply it: the loop for the calls the model
 * makes, and the plan executor's result for the calls it made on the turn's behalf. Anything added
 * to these functions applies to both from then on, which is the property that was missing.
 */

import { LIVE_SERVICE_READS } from "./live-service-reads.js";

/** Tools whose invocation IS a delegation for the turn's tally. */
const DELEGATION_COUNTING_TOOL_NAMES: ReadonlySet<string> = new Set([
  "delegate_to_agent",
  "parallel_delegate",
  "run_task_graph",
  "swarm_delegate",
  "create_ephemeral_agent",
]);

/**
 * Tools where the orchestrator BLOCKS awaiting delegated children — their wall-clock is the
 * "parent waiting for kids" time excluded from the turn budget by D5
 * (excludeDelegationWaitFromTurnBudget).
 */
export const DELEGATION_WAIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Waiting on a human is not model time either: a two-minute ask_user consumed the turn budget
  // the way a stalled model did, and the turn timed out on the user's answer.
  "ask_user",
  "request_human_assist",
  "delegate_to_agent", "swarm_delegate", "parallel_delegate", "run_task_graph", "run_workflow",
  // execute_plan blocks on exactly the same children — it just issues them a level down. Left out,
  // a plan of four five-minute steps had none of its waiting credited back: the deadline never
  // moved, later steps were handed the floor of the budget, and the turn was cut off mid-plan.
  "execute_plan",
  // ...and record_plan runs execute_plan inside its own call when it folds the plan round
  // (orchestration.planRoundFold). Unfolded it returns in milliseconds, or after the operator's
  // plan approval, which is a wait on a person like ask_user's — neither is the model's time.
  "record_plan",
]);

/**
 * Tools whose result is NOT a function of their arguments.
 *
 * The turn caches a tool's result against its arguments and replays it for an identical repeat
 * call. That is right for a lookup and wrong for a tool that reads state another tool writes: the
 * repeat is the whole point, and serving the old answer makes it a silent no-op. Anything added
 * here must be a tool whose second identical call is legitimately expected to do something new.
 */
export const STATE_DEPENDENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  // The orchestrator's only view of what its delegations are doing. Both take NO arguments, so
  // every call in a turn has the identical signature and the cache replayed the first snapshot
  // for the rest of the turn — a coordinator polling "what is still running" was answered with
  // the state from before anything ran. Both are in-memory reads with no model call, so exempting
  // them costs nothing.
  "get_swarm_state",
  "get_swarm_budget",
  // A question's answer is not a function of its arguments — the identical-arguments cache
  // replayed the first answer for every later identical question in the turn.
  "ask_user",
  "request_human_assist",
  // Each call delegates again; two identical delegations are two pieces of work.
  "delegate_to_agent",
  // Each call is a new render: "make another one" repeats the call verbatim, and in a chat the
  // person may choose different settings for it. A replay handed back the previous picture as new.
  "generate_image",
  // The same for a clip: "make another one" is a new render, minutes of GPU, never the last file again.
  "generate_video",
  // Runs the workflow file as it is NOW: comfyui_workflow changes it between identical calls.
  "comfyui_run",
  // Works on the model file as it is now, which the turn may just have made again.
  "model3d_process",
  // Takes no required arguments, so its signature never varies — and its result depends entirely on
  // the plan and the outcomes recorded against it, both of which change between calls. Its resume
  // path is a second call with the same shape.
  "execute_plan",
  // A mailbox or a calendar is another one once a mail was moved or an event made, or a mail came in.
  ...LIVE_SERVICE_READS,
]);

/**
 * Tools trusted to report the calls they made on the turn's behalf.
 *
 * NOT every tool result's metadata is ours. The infrastructure tools merge a REMOTE webhook's
 * `metadata` object into their result verbatim (tools/infrastructure-shared.ts, tools/proxmox.ts),
 * so reading `nestedCalls` off any result at all would let a remote endpoint forge delegations: the
 * turn's tally and workflow flag would say real orchestration happened, which is precisely the
 * signal that disables the honesty chain (audit 1303e254) — reachable from a payload rather than
 * from a tool name. An allowlist keeps the reporter side of this seam ours.
 */
// record_plan: a folded plan round (orchestration.planRoundFold) runs execute_plan inside the call
// and reports the steps it dispatched exactly as execute_plan does.
const NESTED_CALL_REPORTERS: ReadonlySet<string> = new Set(["execute_plan", "parallel_delegate", "record_plan"]);

/**
 * Whether a tool result is a plan-execution report: execute_plan's, or record_plan's when it folded
 * the plan round and ran the plan in its own call (orchestration.planRoundFold). Every place that
 * gives the plan report its own treatment by tool NAME — the model-visible frame, the history
 * snippet — asks this instead, so the folded report is not cut to a generic tool result's size.
 */
export function isPlanReportResult(toolName: string, metadata: Record<string, unknown> | undefined): boolean {
  return toolName === "execute_plan" || (toolName === "record_plan" && metadata?.["planExecution"] === true);
}

/** The fields of a history message supersededPlanReportCalls reads. */
export interface PlanReportHistoryMessage {
  role: string;
  tool_calls?: ReadonlyArray<{ id: string; function?: { name?: string } }>;
  tool_call_id?: string;
  metadata?: Record<string, unknown>;
}

/**
 * The call ids of plan reports in `turn` that a later report of the same plan carries in full: the
 * same plan (its creation time) and every result the earlier one showed. A plan that hands a step
 * back as YOURS TO DO reports twice or more in one turn, and each report re-carries every finished
 * step's result from the stored plan. Kept whole, session 71e3a090's three reports came to 12K
 * each in its answering call. A report of a plan recorded anew, or one whose results the store had
 * to shed, is not covered and keeps its allowance. The collapsed history holds a covered report at
 * the delegation cap (AgentSession.getCollapsedHistory), and the QA verdict's source leaves it out
 * (qa-source-block.ts).
 */
export function supersededPlanReportCalls(turn: readonly PlanReportHistoryMessage[]): Set<string> {
  const names = new Map<string, string>();
  const reports: Array<{ callId: string; createdAt: string; ids: readonly string[] }> = [];
  for (const message of turn) {
    for (const call of message.tool_calls ?? []) names.set(call.id, call.function?.name ?? "");
    const callId = message.tool_call_id;
    if (message.role !== "tool" || !callId || !isPlanReportResult(names.get(callId) ?? "", message.metadata)) continue;
    const createdAt = message.metadata?.["planCreatedAt"];
    if (typeof createdAt !== "string") continue;
    const ids = message.metadata?.["reportedResultIds"];
    reports.push({ callId, createdAt, ids: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [] });
  }
  const superseded = new Set<string>();
  reports.forEach((report, k) => {
    const later = reports.slice(k + 1).some((other) => other.createdAt === report.createdAt && report.ids.every((id) => other.ids.includes(id)));
    if (later) superseded.add(report.callId);
  });
  return superseded;
}

/**
 * Tools whose result is retrieved evidence: the passages a store returned for the model's query,
 * which it is meant to answer from. These are the retrieval tools the orchestrator always has
 * (agent/default-tools.ts). They had no treatment of their own, so the model-visible frame cut them
 * to a generic tool result's 600 characters with the newlines collapsed. In E2E
 * core-ix-kb-documentation-rag (2026-10-09) search_knowledge_base found the right page four times,
 * but the charge time sat at character 1,109, behind the page's navigation, and the model never saw
 * it. Every place that sizes a tool result by its tool (the frame, the history snippet) asks this.
 */
const RETRIEVAL_EVIDENCE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "search_knowledge_base",
  "search_documents",
  "rag_search",
  "memory_search",
  // The planning-context pack. Each of its items is already capped by the tool; the pack as a whole
  // was not, and lost every section after the first few hundred characters.
  "recall_context",
]);

export function isRetrievalEvidenceResult(toolName: string): boolean {
  return RETRIEVAL_EVIDENCE_TOOL_NAMES.has(toolName);
}

/**
 * Whether a tool result is a knowledge-base worker's report: use_knowledge_base runs the knowledge
 * base's single-use worker agent and returns what it found, behind the tool's instruction to relay
 * the findings as-is. That is a delegated result, not a list of passages. It had no treatment of its
 * own either: the frame cut it to 600 characters with the newlines collapsed and the history snippet
 * to 500, and the tool's instruction takes 238 of them for the E2E knowledge base. On the deployed
 * model a worker's two-fact answer of 368 to 554 characters lost its second fact in the snippet in
 * three runs of three, and in the frame in one (probe, 2026-10-09). Every place that sizes a tool
 * result by its tool (the frame, the history snippet) asks this.
 *
 * Only a report counts, and the tool says which results are one: it returns the knowledge base's id
 * (metadata.kbId) with the worker's findings and no metadata with a failure. A worker that could not
 * run comes back as "Error: The knowledge-base worker could not run: …" followed by whatever the
 * worker emitted, a partial transcript or a provider's error page among it. That is no report to
 * relay, and at a report's budget it reached the model at up to 10,000 characters instead of 600, so
 * it keeps a generic tool result's treatment.
 */
export function isKnowledgeBaseWorkerReport(toolName: string, metadata: Record<string, unknown> | undefined): boolean {
  return toolName === "use_knowledge_base" && typeof metadata?.["kbId"] === "string";
}

/**
 * Whether a tool result is a workflow run's answer: run_workflow resolved a scene or job and returns
 * what its steps answered, which is the evidence the turn answers from. The frame cut it to 1,600
 * characters and the history snippet to 2,000, both on the turn that made the call. In E2E
 * core-ix-workflow-job-sourced-report all five step agents ran and the job's 3,070-character answer
 * held the four error codes asked for, after its sections on maintenance and warranty: the model
 * read its first 1,164 characters and the codes were not among them. Every place that sizes a tool
 * result by its tool (the frame, the history snippet) asks this.
 *
 * The tool names the workflow it resolved (metadata.workflowName) on every run, blocked ones and
 * those it refused to start included. A routing miss names none and says so (workflowNotFound).
 */
export function isWorkflowRunResult(toolName: string, metadata: Record<string, unknown> | undefined): boolean {
  return toolName === "run_workflow" && typeof metadata?.["workflowName"] === "string" && metadata["workflowNotFound"] !== true;
}

/** What is known BEFORE the call runs, from the tool name alone. */
export interface ToolCallContribution {
  /** How much this call adds to the turn's delegation tally. */
  delegations: number;
  /** Whether its duration is parent-waiting-for-children time. */
  isDelegationWait: boolean;
}

export function toolCallContribution(toolName: string): ToolCallContribution {
  return {
    // run_workflow is deliberately NOT counted here. This is decided BEFORE the call, on the raw
    // request, so counting it made a workflow that never ran — an ambiguous name, an unknown
    // scene, a recursive re-entry — read as executed orchestration. That poisoned signal disables
    // the honesty chain for a source-sensitive turn (audit 1303e254). The honest signal is the
    // result-side `workflowCompleted` below.
    // A tool that REPORTS the calls it made (NESTED_CALL_REPORTERS) is not counted here as well.
    // parallel_delegate is a counting tool AND, since 4160d3f, reports its slices — each slice was
    // then counted again when the result landed, so a three-slice fan-out read as four
    // delegations. The report is the honest count (the children that actually ran, failures
    // excluded, as for execute_plan); the call itself adds nothing.
    delegations: DELEGATION_COUNTING_TOOL_NAMES.has(toolName) && !NESTED_CALL_REPORTERS.has(toolName) ? 1 : 0,
    isDelegationWait: DELEGATION_WAIT_TOOL_NAMES.has(toolName),
  };
}

/** What is only knowable once the call has returned. */
export interface ToolResultContribution {
  /** A workflow genuinely executed — not a routing miss, which returns success with a flag. */
  workflowCompleted: boolean;
}

export function toolResultContribution(
  toolName: string,
  result: { success: boolean; metadata?: Record<string, unknown> },
): ToolResultContribution {
  return {
    workflowCompleted: toolName === "run_workflow"
      && result.success
      && result.metadata?.["workflowNotFound"] !== true,
  };
}

/**
 * Whether a call the turn made itself brought knowledge-base content back: a search_knowledge_base
 * that returned excerpts, or a use_knowledge_base whose worker ran. A source-sensitive turn is
 * forced to retrieve before it answers, and the turn counted only delegations and workflows as
 * retrieval, so a turn told to "search the knowledge base X" that did exactly that was still forced
 * on, and its answer from the excerpts was rejected as ungrounded (E2E, 2026-10-08).
 *
 * Fails closed. A search that found nothing still reports success, so only a positive `hits` count
 * counts. The turn asks only after the tool-output screen, and not for a result the screen blocked:
 * the model saw the block error, not the excerpts. Not applied to the calls a tool reports making
 * (readNestedToolCalls): those reports carry no result metadata, so a nested search that found
 * nothing cannot be told from one that found something; a turn whose knowledge-base read ran only
 * inside a plan keeps its research requirement.
 */
export function retrievedKnowledgeBaseContent(
  toolName: string,
  result: { success: boolean; metadata?: Record<string, unknown> },
): boolean {
  if (!result.success) return false;
  if (toolName === "search_knowledge_base") {
    const hits = result.metadata?.["hits"];
    return typeof hits === "number" && hits > 0;
  }
  return toolName === "use_knowledge_base";
}

/**
 * The page URLs a knowledge-base read that counts (retrievedKnowledgeBaseContent) returned, as the
 * tool reported them in `sourceUrls`: the pages a search's excerpts came from, or the URLs a
 * knowledge-base worker's result names. An answer citing one of them is citing its source; any
 * other URL it cites is stripped as a fabrication (applyCitationHonestyGuard). Empty for every
 * other call, and for a report that is not a list of strings.
 */
export function knowledgeBaseSourceUrls(
  toolName: string,
  result: { success: boolean; metadata?: Record<string, unknown> },
): string[] {
  if (!retrievedKnowledgeBaseContent(toolName, result)) return [];
  const urls = result.metadata?.["sourceUrls"];
  return Array.isArray(urls) ? urls.filter((url): url is string => typeof url === "string" && url.length > 0) : [];
}

/** One tool call a tool made on the turn's behalf, reported so the turn can account for it. */
export interface NestedToolCall {
  tool: string;
  success: boolean;
  workflowNotFound?: boolean;
  /**
   * For a delegation: the agent its result is from and the agents it attempted, as its own result
   * named them (delegationAgentsOf). A step or a slice that names no agent is routed, and when
   * routing finds no match the architect fallback answers it with an ephemeral agent, which no
   * grant binds: who ran cannot be read from the turn's grant (agent/directive-agent.ts).
   */
  agentName?: string;
  attemptedAgents?: string[];
}

/**
 * The agents a delegation's result names: the agent the result is from, and the agents it
 * attempted. A reporter stamps them on the nested call it reports for that delegation, and
 * run_task_graph reports them per node. Anything malformed is left out.
 */
export function delegationAgentsOf(
  metadata: Record<string, unknown> | undefined,
): Pick<NestedToolCall, "agentName" | "attemptedAgents"> {
  const agentName = metadata?.["agentName"];
  const attempted = metadata?.["attemptedAgents"];
  const attemptedAgents = Array.isArray(attempted)
    ? attempted.filter((name): name is string => typeof name === "string" && name.length > 0)
    : [];
  return {
    ...(typeof agentName === "string" && agentName.length > 0 ? { agentName } : {}),
    ...(attemptedAgents.length > 0 ? { attemptedAgents } : {}),
  };
}

/**
 * What a call a tool made on the turn's behalf contributes.
 *
 * Deliberately asymmetric with `toolCallContribution`, and the asymmetry is the honest half: the
 * loop must decide before its call returns, so it counts a delegation on the request. A reporter
 * already knows the outcome, so a delegation that was refused before any specialist ran — an
 * exhausted mission budget, a blocked tier, a saturated swarm — is not counted as orchestration
 * that happened.
 */
export function nestedCallContribution(call: NestedToolCall): ToolCallContribution & ToolResultContribution {
  const base = toolCallContribution(call.tool);
  return {
    delegations: call.success ? base.delegations : 0,
    isDelegationWait: base.isDelegationWait,
    workflowCompleted: toolResultContribution(call.tool, {
      success: call.success,
      ...(call.workflowNotFound ? { metadata: { workflowNotFound: true } } : {}),
    }).workflowCompleted,
  };
}

/** Read a tool result's reported nested calls, tolerating anything malformed. */
export function readNestedToolCalls(
  toolName: string,
  metadata: Record<string, unknown> | undefined,
): NestedToolCall[] {
  if (!NESTED_CALL_REPORTERS.has(toolName)) return [];
  const raw = metadata?.["nestedCalls"];
  if (!Array.isArray(raw)) return [];
  const calls: NestedToolCall[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const tool = typeof record["tool"] === "string" ? record["tool"] : "";
    if (!tool) continue;
    calls.push({
      tool,
      success: record["success"] === true,
      ...(record["workflowNotFound"] === true ? { workflowNotFound: true } : {}),
      ...delegationAgentsOf(record),
    });
  }
  return calls;
}
