/**
 * What this turn's tools returned, for the QA verdict (orchestration.qaVerdictSeesSources).
 *
 * The verdict is asked to ground a PASS in "a concrete verifiable fact from the answer's tool
 * results", and was never shown them: it saw the criteria, the answer and (qa-turn-record.ts) the
 * files and the user's words. Measured on this deployment (2026-10-17, three scenarios, five runs
 * each), it failed correct answers 60-100% of the time, citing the missing evidence or its own,
 * older knowledge ("Node.js 24 does not exist"). This block puts the results after the answer.
 *
 * The current turn's results and the shared findings the answer's writer was given, and only what
 * can be a fact: routing tools (which agent could
 * do it, the swarm's state) and a plan without its results are left out. When the results do not
 * fit the budget the block is left out whole: a reviewer shown part of the source would read every
 * fact from the rest as invented.
 *
 * INVARIANT: imports only leaf modules, so runtime.ts can use it without a cycle.
 */
import { planReportResultsForDisplay, stripDelegateRelayFrame } from "./runtime-evidence-dump.js";
import { currentTurnStartIndex, type TurnBoundaryMessage } from "./turn-boundary.js";
import { supersededPlanReportCalls } from "./turn-tool-contribution.js";

/**
 * Characters of results the block carries at most; past it, the block is left out.
 *
 * 8,000 until 2026-12-08, and every research plan went over it: session 71e3a090 had a document's
 * excerpts and three plan reports, the reviewer saw none of it (a 3,706-token prompt) and passed an
 * answer that multiplied a stated total again. Now a plan's latest report alone counts, and it
 * holds up to 32,000 characters of results (tools/plan-executor.ts REPORTED_RESULTS_TOTAL_CHARS);
 * 64,000 fits it beside an attached document's excerpts (24,000 at most) and stays well inside the
 * reviewer's window. A big block costs only the turns that have one.
 */
export const QA_SOURCE_MAX_CHARS = 64_000;

export const QA_SOURCE_HEADER = "SOURCE — what this turn's tools and specialists returned, and the findings they shared, which the ANSWER above was written from. "
  + "It is not part of the answer. Check two things against it: every fact the ANSWER states is in the source (a fact the "
  + "source does not contain, or contradicts, is invented — FAIL), and the ANSWER itself leaves out nothing the criteria ask "
  + "for (FAIL if it does). Judge facts only against this source, never against your own knowledge: it may be out of date, "
  + "and a version, date or event you do not know of is not wrong for that reason.";
export const QA_SOURCE_FOOTER = "(end of source)";

/** Tools whose results say how the turn was routed, not what is true. */
const ROUTING_TOOLS = new Set([
  "search_agents", "list_agents", "agent_catalog", "search_workflows", "search_skills", "search_tools", "load_tool", "get_swarm_state",
]);

const EVIDENCE_LEAD = "Observed evidence:";

export interface SourceHistoryMessage extends TurnBoundaryMessage {
  content?: string | null;
  tool_call_id?: string;
  tool_calls?: ReadonlyArray<{ id: string; function?: { name?: string } }>;
  metadata?: Record<string, unknown>;
}

/** Labels the shared findings in the block, after the tools' results. */
export const QA_SHARED_FINDINGS_LABEL = "[shared findings]";

/**
 * The SOURCE block for the verdict, or "" when the turn's tools returned nothing that fits.
 *
 * `sharedFindings`: the "- key: value" lines the answer's writer was given (evidence-recovery.ts
 * sharedFindingLines). A specialist's findings reach the answer that way as well as through its
 * result, and a figure only a finding held read as invented: session 04d6ccd2's reviewer failed
 * a payload the answer had from a shared finding, and the rewrite it asked for was thrown away.
 * They count toward the budget like any result: shown without the rest, the rest reads as invented.
 */
export function formatQaSourceBlock(
  history: readonly SourceHistoryMessage[],
  options: { maxChars?: number; header?: string; sharedFindings?: readonly string[] } = {},
): string {
  const turn = history.slice(currentTurnStartIndex(history) + 1);
  const toolNames = new Map<string, string>();
  for (const message of turn) {
    for (const call of message.tool_calls ?? []) toolNames.set(call.id, call.function?.name ?? "");
  }
  // A plan that handed a step back reports again once it is resumed, and the later report carries
  // every result the earlier one did: shown both, the reviewer read the same results twice, and in
  // session 71e3a090 three such reports put the block over its budget, so it was left out whole.
  const superseded = supersededPlanReportCalls(turn);
  const pieces: string[] = [];
  for (const message of turn) {
    if (message.role !== "tool") continue;
    if (message.tool_call_id && superseded.has(message.tool_call_id)) continue;
    const name = message.tool_call_id ? toolNames.get(message.tool_call_id) ?? "" : "";
    if (ROUTING_TOOLS.has(name)) continue;
    const metadata = message.metadata ?? {};
    const text = sourceText(String(message.content ?? ""), metadata, name);
    if (!text) continue;
    const agent = typeof metadata["agentName"] === "string" ? metadata["agentName"] : "";
    const label = metadata["planExecution"] === true ? "" : agent || name;
    pieces.push(label ? `[${label}]\n${text}` : text);
  }
  const findings = (options.sharedFindings ?? []).filter((line) => line.trim());
  if (findings.length > 0) pieces.push(`${QA_SHARED_FINDINGS_LABEL}\n${findings.join("\n")}`);
  if (pieces.length === 0) return "";
  const body = pieces.join("\n\n");
  if (body.length > (options.maxChars ?? QA_SOURCE_MAX_CHARS)) return "";
  return [options.header ?? QA_SOURCE_HEADER, body, QA_SOURCE_FOOTER].join("\n");
}

/** What a tool result says, without what frames it for the orchestrator. `name`: the tool, where it is known. */
export function sourceText(content: string, metadata: Record<string, unknown>, name = ""): string {
  // A plan's report: its steps' results, without the executor's instructions to the orchestrator.
  if (metadata["planExecution"] === true) return (planReportResultsForDisplay(content) ?? "").trim();
  // A plan with no results yet is what the orchestrator meant to do, not a finding.
  if (name === "record_plan") return "";
  // A delegated result: the specialist's evidence, without the relay frame around it.
  const at = content.indexOf(EVIDENCE_LEAD);
  return stripDelegateRelayFrame(at >= 0 ? content.slice(at + EVIDENCE_LEAD.length) : content).trim();
}
