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
 * can be a fact: routing tools (which agent could do it, the swarm's state) and a plan without its
 * results are left out. When they do not fit the budget the block is left out whole: a reviewer shown
 * part of the source would read every fact from the rest as invented. Beside them, while there is
 * room, the figures of the answer that a program worked out again.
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

/**
 * Tools whose results say how the turn was routed, not what is true, or, as a stage's, only repeat how the
 * assistant titled what it shows: that is part of the answer under review, and never what backs it.
 */
const ROUTING_TOOLS = new Set([
  "show_on_stage",
  "search_agents", "list_agents", "agent_catalog", "search_workflows", "search_skills", "search_tools", "load_tool", "get_swarm_state",
]);

/** Tools that read back what the conversation has found already: nothing this turn found itself. */
const READ_BACK_TOOLS = new Set(["recall_context", "read_shared_facts"]);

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
 * Labels the findings the turns before this one left. The answer may state them ("instead of 1.153,54
 * before"), so they are a source; but nothing in a finding says which question it answered, and listed
 * among this turn's findings an earlier calculation read as this question's result: session 2b3b3718's
 * right answer at 4.5 % was failed for not giving the figures of 4.1 %. Only beside results of this turn:
 * an answer that goes back to earlier ones alone ("put both in a table") has nothing to tell them from.
 * And only when the user's words name a value of their own: "weiter", a go-ahead or a job's next step goes
 * on with the question before, so its findings are this one's as well, and under this label the reviewer
 * failed right answers for them (docs/staged-orchestration.md). A digit tells: "mach Variante 2" and a mail
 * that quotes its thread count as naming one, "mit sechs Kilowatt" does not.
 */
export const QA_EARLIER_LABEL = "[shared findings of earlier turns of this conversation, each for the values asked then]";

/**
 * Labels the figures of the answer that a program worked out again (calculation-recheck.ts), each with
 * the words around it. Other numbers there are left out: nobody checked those, and in the source they
 * would read as backed. No tool returned the listed ones, so without this line they read as invented: a
 * live answer was failed for "145 minutes longer", which the calculation guard had confirmed a moment
 * before (2026-12-24).
 */
export const QA_RECOMPUTED_FIGURES_LABEL = "[recomputed: only these figures of the ANSWER were worked out again, by a program that was not shown them, which came to the same]";

/**
 * Closes a source that holds one of these two lists beside this turn's results. They had the reviewer
 * pass right answers it had failed, but take a figure the answer made up beside them for granted as well;
 * closed like this it notices as many of those as without the lists (measured 2026-12-24,
 * docs/staged-orchestration.md).
 */
export const QA_LISTS_FOOTER = "(end of source — a figure of the ANSWER that stands nowhere in it is invented, in a comparison too)";

/** A result of this turn as the orchestrator read it. `label`: who returned it, "" for a plan, whose steps say it. */
export interface TurnResult {
  name: string;
  label: string;
  content: string;
  metadata: Record<string, unknown>;
}

/** This turn's results that can state a fact, in their order. */
export function factualResults(history: readonly SourceHistoryMessage[]): TurnResult[] {
  const turn = history.slice(currentTurnStartIndex(history) + 1);
  const toolNames = new Map<string, string>();
  for (const message of turn) {
    for (const call of message.tool_calls ?? []) toolNames.set(call.id, call.function?.name ?? "");
  }
  // A plan that handed a step back reports again once it is resumed, and the later report carries
  // every result the earlier one did: shown both, the reviewer read the same results twice, and in
  // session 71e3a090 three such reports put the block over its budget, so it was left out whole.
  const superseded = supersededPlanReportCalls(turn);
  return turn.flatMap((message): TurnResult[] => {
    if (message.role !== "tool" || (message.tool_call_id && superseded.has(message.tool_call_id))) return [];
    const name = message.tool_call_id ? toolNames.get(message.tool_call_id) ?? "" : "";
    if (ROUTING_TOOLS.has(name)) return [];
    const metadata = message.metadata ?? {};
    const agent = typeof metadata["agentName"] === "string" ? metadata["agentName"] : "";
    return [{ name, label: metadata["planExecution"] === true ? "" : agent || name, content: String(message.content ?? ""), metadata }];
  });
}

/**
 * The SOURCE block for the verdict, or "" when the turn's tools returned nothing that fits.
 *
 * `sharedFindings`: the "- key: value" lines the answer's writer was given (evidence-recovery.ts
 * sharedFindingsByTurn). A specialist's findings reach the answer that way as well as through its
 * result, and a figure only a finding held read as invented: session 04d6ccd2's reviewer failed
 * a payload the answer had from a shared finding, and the rewrite it asked for was thrown away.
 * They count toward the budget like any result: shown without the rest, the rest reads as invented.
 * `earlierFindings`: those of them that earlier turns left, under a label of their own where `userWords`,
 * what the person typed this turn, name a value.
 * `recomputedFigures`: figures of the answer no result states, which a program worked out again. They
 * are no source by themselves, and never push one out.
 */
export function formatQaSourceBlock(
  history: readonly SourceHistoryMessage[],
  options: {
    maxChars?: number; header?: string; userWords?: string; sharedFindings?: readonly string[];
    earlierFindings?: readonly string[]; recomputedFigures?: ReadonlyArray<{ before: string; figure: string; after: string }>;
  } = {},
): string {
  const pieces: string[] = [];
  let own = false;
  for (const { name, label, content, metadata } of factualResults(history)) {
    const text = sourceText(content, metadata, name, true);
    if (!text) continue;
    pieces.push(label ? `[${label}]\n${text}` : text);
    own ||= !READ_BACK_TOOLS.has(name);
  }
  const said = (lines: readonly string[] = []): string[] => lines.filter((line) => line.trim());
  const findings = said(options.sharedFindings);
  const earlierFindings = said(options.earlierFindings);
  own ||= findings.length > 0;
  const apart = own && earlierFindings.length > 0 && /\d/.test(options.userWords ?? "");
  const listed = apart ? findings : [...findings, ...earlierFindings];
  if (listed.length > 0) pieces.push([QA_SHARED_FINDINGS_LABEL, ...listed].join("\n"));
  if (apart) pieces.push([QA_EARLIER_LABEL, ...earlierFindings].join("\n"));
  if (pieces.length === 0) return "";
  const results = pieces.join("\n\n");
  const words = (text: string): string => text.replace("\n", "").replace(/\d+(?:[.,:]\d+)*/g, "…");
  const recomputed = (options.recomputedFigures ?? []).map(({ before, figure, after }) => `- ${figure} in "${words(before)}${figure}${words(after)}"`);
  const all = recomputed.length > 0 ? [results, [QA_RECOMPUTED_FIGURES_LABEL, ...recomputed].join("\n")].join("\n\n") : results;
  const body = [all, results].find((text) => text.length <= (options.maxChars ?? QA_SOURCE_MAX_CHARS));
  if (body === undefined) return "";
  const footer = apart || (own && body !== results) ? QA_LISTS_FOOTER : QA_SOURCE_FOOTER;
  return [options.header ?? QA_SOURCE_HEADER, body, footer].join("\n");
}

/**
 * What of the block a quote can be found in as backed (orchestration.qaContest): what was returned and
 * found. Not the reviewer's instructions around it, nor the words around a recomputed figure, which are
 * the answer's own.
 */
export function quotableQaSource(block: string): string {
  return block.slice(0, block.lastIndexOf("\n")).replace(QA_SOURCE_HEADER, "").split(`\n\n${QA_RECOMPUTED_FIGURES_LABEL}\n`)[0]!;
}

/**
 * What a tool result says, without what frames it for the orchestrator. `name`: the tool, where it is
 * known. `keepAgents`: who returned each result of a plan stays with it, as the block's own labels say it
 * for a single delegation. The verdict needs it: asked for a result "berechnet vom calculator-Agenten",
 * it failed right answers because the plan's report named only the step.
 */
export function sourceText(content: string, metadata: Record<string, unknown>, name = "", keepAgents = false): string {
  // A plan's report: its steps' results, without the executor's instructions to the orchestrator.
  if (metadata["planExecution"] === true) return (planReportResultsForDisplay(content, {}, keepAgents) ?? "").trim();
  // A plan with no results yet is what the orchestrator meant to do, not a finding.
  if (name === "record_plan") return "";
  // A delegated result: the specialist's evidence, without the relay frame around it.
  const at = content.indexOf(EVIDENCE_LEAD);
  return stripDelegateRelayFrame(at >= 0 ? content.slice(at + EVIDENCE_LEAD.length) : content).trim();
}
