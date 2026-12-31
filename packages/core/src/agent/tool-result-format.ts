/**
 * Model-visible tool-result framing (god-file seam).
 *
 * `buildModelVisibleToolResult` rewrites raw tool/sub-agent output into the
 * canonical "Delegated result from … — TASK …" frame the orchestrator LLM sees,
 * plus the small PURE text helpers it needs. These do not touch any main-loop
 * mutable closure, so they relocate cleanly out of runtime.ts.
 *
 * INVARIANT: this module imports ONLY leaf modules (runtime-utils,
 * runtime-evidence-dump, interrupted-delegation-evidence, container-failure,
 * effort-context, artifact-metadata, the config loader). It must NEVER import from runtime.js — keep it a true leaf.
 *
 * `looksLikeDelegatedFailureEvidence` is also used by
 * classifyPostOrchestrationDisposition (which stays in runtime.ts), so runtime.ts
 * imports it back from here — a one-directional edge, no cycle.
 */
import { effectiveMaxDelegatedResultChars, effectiveOrchestration } from "../runtime/effort-context.js";
import { looksLikeProviderErrorEcho } from "./container-failure.js";
import { budgetCutLine, collapseWhitespace, stripPresentationFormatting, looksLikeOrchestrationOnlyEvidence } from "./runtime-utils.js";
import {
  looksLikeRawWorkspaceToolDump,
  formatRawWorkspaceToolDumpFailure,
} from "./runtime-evidence-dump.js";
import {
  EVIDENCE_SECTION_RE,
  extractUsefulInterruptedDelegationEvidence,
  looksLikeInterruptedDelegationWithoutUsableEvidence,
} from "./interrupted-delegation-evidence.js";
import { collectArtifactRecords, isScreenshot, type ArtifactRecord } from "./artifact-metadata.js";
import {
  EXECUTIONS_HEADER,
  PRODUCED_FILES_HEADER,
  RUN_STOP_HEADER,
  TOOL_DECLINES_HEADER,
  TOOL_FAILURES_HEADER,
  TOOL_FAILURES_UNRECOVERED_HEADER,
  executionRecordLine,
  noExecutionCompleted,
  readExecutionRecord,
  unbackedFiguresMasked,
} from "./delegated-run-record.js";
import { UNOBSERVED_FIGURE_MARKER } from "./figure-provenance.js";
import { defangFramingMarkers } from "../guardrails/framing-markers.js";
import { IN_REPLY_LANGUAGE } from "./reply-language.js";
import { isKnowledgeBaseWorkerReport, isPlanReportResult, isRetrievalEvidenceResult, isWorkflowRunResult } from "./turn-tool-contribution.js";
import { getConfig } from "../config/loader.js";

export function truncateForContext(value: string, maxChars: number): string {
  const normalized = collapseWhitespace(value);
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

export function truncatePlainText(value: string, maxChars: number): string {
  const normalized = value.trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** What the turn loop knows about a tool result that the result's text does not say. */
export interface ToolResultFrameContext {
  /**
   * The text the turn loop appended to the result itself (agent/runtime.ts: its identical-output
   * notice, its cached-result note), exactly as appended. A retrieval result cut to its budget keeps
   * it after the cut line, and only it. A closing "[System notice: …]" paragraph the TOOL returned
   * is retrieved content, which a crawled page or a stored memory can carry, and goes with the cut:
   * lifted past the harness's own cut line it would read as the runtime speaking.
   */
  readonly runtimeNote?: string;
  /**
   * The turn's tally of the retrieval evidence its frames have shown the model (agent/runtime.ts
   * keeps one per turn). A retrieval result is held to what the tally leaves of the turn's budget
   * (retrievalEvidenceAllowance) and adds what it shows. Without a tally the result is allowed the
   * whole budget.
   */
  readonly retrievalShown?: RetrievalEvidenceTally;
  /**
   * The turn's tally of the workflow-run frames it has shown the model, in characters (agent/runtime.ts
   * keeps one per turn). A run's frame is held to what the tally leaves of the turn's budget
   * (workflowRunResultAllowance) and adds what it shows. Without a tally it is allowed the whole budget.
   */
  readonly workflowShown?: { chars: number };
}

/** What one turn's retrieval frames have shown the model. */
export interface RetrievalEvidenceTally {
  /** The characters the turn's retrieval frames have shown. */
  chars: number;
  /**
   * The turn's budget, when it is not retrieval.documentRag.maxContextChars: a turn the user
   * attached a document to gets retrievalEvidenceTurnBudget's.
   */
  budget?: number;
  /**
   * How much of each excerpt the turn has shown the model, from the excerpt's start, by the key its
   * tool gave it (search_documents' metadata.excerpts). The [DOCUMENT CONTEXT] excerpts the turn
   * started with are in it too. A search that returns an excerpt again shows only what is new of it.
   */
  excerpts?: Map<string, number>;
}

/** retrieval.documentRag.maxContextChars's schema default, for a config that does not carry it. */
const DEFAULT_RETRIEVAL_EVIDENCE_MAX_CHARS = 6000;
/** retrieval.documentRag.attachedTurnMaxContextChars's schema default, likewise. */
const DEFAULT_ATTACHED_TURN_RETRIEVAL_MAX_CHARS = 24_000;

/**
 * The retrieval results (isRetrievalEvidenceResult) one turn shows the model, in characters: a
 * total for the turn, not a ceiling per result. It is retrieval.documentRag.maxContextChars, the cap
 * on the document excerpts a turn injects on its own; a search the model makes itself returns the
 * same kind of excerpts. One result is never allowed more, in the frame or in the history snippet of
 * the turn that made the call.
 */
export function retrievalEvidenceMaxChars(): number {
  const configured = getConfig().retrieval?.documentRag?.maxContextChars;
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_RETRIEVAL_EVIDENCE_MAX_CHARS;
}

/**
 * The retrieval budget of a turn the user attached a document to, or undefined for any other turn
 * (which keeps retrievalEvidenceMaxChars). Such a turn is about the document, and its searches are
 * how the model reads it: at 6,000 characters a turn, a 7,000-character section of a plan came back
 * as its first 1,400 characters on every later search (session 7afef123, 2026-12-05), the model
 * searched again for the rest eleven times and the loop brake ended the turn.
 * retrieval.documentRag.attachedTurnMaxContextChars, never below the ordinary budget.
 */
export function retrievalEvidenceTurnBudget(documentsAttachedThisTurn: boolean): number | undefined {
  if (!documentsAttachedThisTurn) return undefined;
  const configured = getConfig().retrieval?.documentRag?.attachedTurnMaxContextChars;
  const attached = typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_ATTACHED_TURN_RETRIEVAL_MAX_CHARS;
  return Math.max(attached, retrievalEvidenceMaxChars());
}

/**
 * The most one retrieval result can show on any turn: the larger of the two budgets. The collapsed
 * history of the turn that made the call holds a result to it; the frame has already held the result
 * to its own turn's allowance.
 */
export function retrievalEvidenceCeilingChars(): number {
  return retrievalEvidenceTurnBudget(true) ?? retrievalEvidenceMaxChars();
}

/** A result the turn's earlier ones have left less than this share of the budget gets this share. */
const RETRIEVAL_EVIDENCE_FLOOR_DIVISOR = 4;

/**
 * What one retrieval result may show, after the turn's earlier retrieval results have shown
 * `charsShown`: what they left of the turn's budget, and no less than a quarter of it. Every result
 * is sent again with each later prompt of the turn, and the history trim steps in only once a
 * prompt is already over the window's budget, so a budget granted to each result let a turn of
 * several searches carry several budgets into every prompt after them. The floor keeps a later
 * search readable, the head of its best-ranked passages, once earlier ones have used the budget up.
 * `budget` is the turn's (RetrievalEvidenceTally.budget), retrievalEvidenceMaxChars when unset.
 */
export function retrievalEvidenceAllowance(charsShown: number, budget: number = retrievalEvidenceMaxChars()): number {
  return Math.max(Math.floor(budget / RETRIEVAL_EVIDENCE_FLOOR_DIVISOR), budget - Math.max(0, charsShown));
}

/** The separator search_documents puts between its excerpts. */
const EXCERPT_SEPARATOR = "\n\n---\n\n";
/** Below this many characters of an excerpt's text, a part of it is not worth its header. */
const MIN_PARTIAL_EXCERPT_CHARS = 200;

interface ParsedExcerpt {
  key: string;
  header: string;
  body: string;
}

/**
 * The excerpts of a result laid out as search_documents writes it ("Top N excerpt(s):", then
 * "[i] (title, score s)\n<text>" joined by EXCERPT_SEPARATOR), each paired with the key its metadata
 * names in the same order; null when the text is not laid out that way, or the keys do not match it.
 */
function parseExcerptResult(text: string, keys: readonly string[]): { head: string; excerpts: ParsedExcerpt[] } | null {
  if (keys.length === 0) return null;
  let at = text.indexOf("\n\n[1] (");
  if (at < 0) return null;
  const head = text.slice(0, at);
  at += 2;
  const excerpts: ParsedExcerpt[] = [];
  for (let i = 1; i <= keys.length; i++) {
    if (!text.startsWith(`[${i}] (`, at)) return null;
    const headerEnd = text.indexOf("\n", at);
    if (headerEnd < 0) return null;
    const header = text.slice(at, headerEnd);
    let end = text.length;
    if (i < keys.length) {
      end = text.indexOf(`${EXCERPT_SEPARATOR}[${i + 1}] (`, headerEnd);
      if (end < 0) return null;
    }
    excerpts.push({ key: keys[i - 1]!, header, body: text.slice(headerEnd + 1, end) });
    at = end + EXCERPT_SEPARATOR.length;
  }
  return { head, excerpts };
}

/** The excerpt keys a retrieval tool listed in its metadata, in its order; [] when it listed none. */
function excerptKeysOf(metadata: Record<string, unknown> | undefined): string[] {
  const listed = metadata?.["excerpts"];
  if (!Array.isArray(listed)) return [];
  const keys = listed.map((entry) => (entry && typeof entry === "object" ? (entry as Record<string, unknown>)["key"] : undefined));
  return keys.every((key): key is string => typeof key === "string" && key.length > 0) ? keys : [];
}

/**
 * A search result whose excerpts carry keys (search_documents), held to `allowance` without showing
 * the model again what this turn has already shown it: an excerpt shown whole is named in one line,
 * one shown in part continues where the earlier view stopped, and the room goes to what is new. A
 * search repeated for the rest of a section then pages through it instead of returning the same head
 * each time. The tally records what this frame shows of each excerpt. Null when the result is not
 * laid out as search_documents writes it; the caller then cuts it like any other retrieval result.
 * Within the allowance and with nothing seen before, the text comes back unchanged.
 */
function frameKeyedExcerpts(
  resultText: string,
  metadata: Record<string, unknown> | undefined,
  allowance: number,
  shown: RetrievalEvidenceTally | undefined,
  runtimeNote = "",
): string | null {
  const keys = excerptKeysOf(metadata);
  if (keys.length === 0) return null;
  const text = resultText.trim();
  const note = runtimeNote.trimEnd();
  const notice = note && text.endsWith(note) ? note : "";
  const parsed = parseExcerptResult(text.slice(0, text.length - notice.length).trimEnd(), keys);
  if (!parsed) return null;

  const total = parsed.excerpts.length;
  // The line naming the excerpts left out entirely, as it will read; room is kept for it whenever
  // an excerpt after the current one could be left out.
  const omittedLine = (from: number): string => (from + 1 < total
    ? `\n\n[Cut to fit the context budget: excerpts ${from + 1} to ${total} of this result are not shown.]`
    : `\n\n[Cut to fit the context budget: excerpt ${total} of this result is not shown.]`);
  const reserveAfter = (i: number): number => (i + 1 < total ? omittedLine(i + 1).length : 0);
  const cutLine = (left: number): string =>
    `\n\n[Cut to fit the context budget: the remaining ${left} characters of this excerpt are not shown; searching for the same passage again shows them.]`;

  const seenBefore = shown?.excerpts;
  const views = new Map<string, number>();
  const pieces: string[] = [];
  let room = allowance - notice.length - parsed.head.length;
  let omittedFrom = -1;
  for (let i = 0; i < total; i++) {
    const { key, header, body } = parsed.excerpts[i]!;
    const joint = pieces.length === 0 ? 2 : EXCERPT_SEPARATOR.length;
    const seen = Math.min(seenBefore?.get(key) ?? 0, body.length);
    if (body.length > 0 && seen >= body.length) {
      const line = `${header} — shown in full earlier in this turn; not repeated here.`;
      if (joint + line.length + reserveAfter(i) > room) { omittedFrom = i; break; }
      pieces.push(line);
      room -= joint + line.length;
      continue;
    }
    const lead = seen > 0
      ? `${header}\n[Continued: the first ${seen} characters of this excerpt were shown earlier in this turn.]\n`
      : `${header}\n`;
    const rest = body.slice(seen);
    // The last excerpt needs no room for the line after it; any other does, in case what follows
    // does not fit.
    if (joint + lead.length + rest.length + reserveAfter(i) <= room) {
      pieces.push(lead + rest);
      room -= joint + lead.length + rest.length;
      views.set(key, body.length);
      continue;
    }
    const fit = room - joint - lead.length - cutLine(rest.length).length - reserveAfter(i);
    if (fit >= MIN_PARTIAL_EXCERPT_CHARS) {
      const part = rest.slice(0, fit).trimEnd();
      pieces.push(lead + part + cutLine(rest.length - part.length));
      views.set(key, seen + part.length);
      omittedFrom = i + 1;
    } else {
      omittedFrom = i;
    }
    break;
  }
  if (pieces.length === 0) {
    // Nothing fits the room the turn has left. The generic cut would show the head of the first
    // excerpt again, which the turn has already seen, and invite the same search once more: say
    // that nothing new is shown instead.
    if (!parsed.excerpts.some((excerpt) => (seenBefore?.get(excerpt.key) ?? 0) > 0)) return null;
    const notShown = total === 1 ? "this result's excerpt is not shown" : `none of this result's ${total} excerpts is shown`;
    return `${parsed.head}\n\n[Cut to fit the context budget: the turn's retrieval budget is used up, so ${notShown}; what the turn has shown of them is in its earlier results.]${notice}`;
  }
  const tail = omittedFrom >= 0 && omittedFrom < total ? omittedLine(omittedFrom) : "";
  if (shown) {
    shown.excerpts ??= new Map();
    for (const [key, chars] of views) shown.excerpts.set(key, Math.max(shown.excerpts.get(key) ?? 0, chars));
  }
  return `${parsed.head}\n\n${pieces.join(EXCERPT_SEPARATOR)}${tail}${notice}`;
}

/**
 * What one knowledge-base worker's report (isKnowledgeBaseWorkerReport) may show the model, in
 * characters, in the frame and in the history snippet of the turn that made the call. The report is
 * a delegated result that the tool tells the model to relay as-is, so it gets the budget a delegated
 * result relayed verbatim gets (delegate_to_agent's long-deliverable frame): the effort-scaled
 * maxDelegatedResultChars, 10,000 characters by default.
 */
export function knowledgeBaseWorkerReportMaxChars(): number {
  return effectiveMaxDelegatedResultChars();
}

/** The most the workflow-run frames of one turn show, whatever an effort tier allows a delegated result. */
const WORKFLOW_RUN_RESULT_CEILING = 40_000;

/**
 * What the workflow-run frames (isWorkflowRunResult) of one turn may show the model, in characters,
 * headers and instructions included: a total for the turn, which is also what the history snippet of
 * the turn that made a call allows one. A run's answer is the evidence the turn answers from, so it
 * gets the budget of a delegated result relayed verbatim, the effort-scaled maxDelegatedResultChars,
 * as a knowledge-base worker's report does, up to 40,000 characters: the max tier's 120,000 went into
 * every later prompt of the turn.
 */
export function workflowRunResultMaxChars(): number {
  return Math.min(effectiveMaxDelegatedResultChars(), WORKFLOW_RUN_RESULT_CEILING);
}

/**
 * What one workflow run's frame may show, after the turn's earlier run frames have shown
 * `charsShown`: what they left of the turn's budget, and no less than a quarter of it, as for
 * retrieval results (retrievalEvidenceAllowance). A retry, a duplicate or a second run of the turn
 * would otherwise carry a second whole budget into every prompt after it.
 */
export function workflowRunResultAllowance(charsShown: number): number {
  const budget = workflowRunResultMaxChars();
  return Math.max(Math.floor(budget / 4), budget - Math.max(0, charsShown));
}

/**
 * A result held to `maxChars`, newlines and table rows kept. A cut keeps the head: a retrieval tool
 * lists its passages most relevant first, and a knowledge-base worker's report opens with the tool's
 * instruction and the worker's findings. A line in place of the rest says how much is missing. The
 * note the turn loop appended stays after that line, when the text still ends with exactly that
 * note: a cut from the end would otherwise take the loop warning with it. Anything else at the end of
 * the text is the tool's and is cut with the rest.
 *
 * With `keepEnd` the cut is from the middle instead: the end keeps two thirds of the room, starting
 * on a line of its own, the head the rest, and the line between them says how much is missing there.
 * A workflow run's answer ends with its last step, the one that writes the deliverable, which a cut
 * from the end took first.
 */
function holdToBudget(resultText: string, maxChars: number, runtimeNote = "", opts: { keepEnd?: boolean } = {}): string {
  const text = resultText.trim();
  if (text.length <= maxChars) return text;
  const note = runtimeNote.trimEnd();
  const notice = note && text.endsWith(note) ? note : "";
  const body = text.slice(0, text.length - notice.length);
  if (opts.keepEnd) {
    const room = Math.max(0, maxChars - notice.length - budgetCutLine(body.length, "middle").length);
    const from = body.length - Math.floor((room * 2) / 3);
    const lineStart = body.indexOf("\n", from) + 1;
    const end = body.slice(lineStart > 0 && lineStart < body.length ? lineStart : from).trimStart();
    const head = body.slice(0, Math.max(0, room - end.length)).trimEnd();
    return `${head}${budgetCutLine(body.length - head.length - end.length, "middle")}${end}${notice}`;
  }
  const head = body.slice(0, Math.max(0, maxChars - notice.length - budgetCutLine(body.length).length)).trimEnd();
  return `${head}${budgetCutLine(body.length - head.length)}${notice}`;
}

export function stripAgentPrefix(value: string): string {
  return value.replace(/^\[[^\]]+\]:\s*/i, "").trim();
}

export function stripWorkflowPreamble(value: string): string {
  // Remove "Workflow <name> [scene|job] completed/blocked ...\n\n" system prefix
  // so only the actual deliverable content reaches the orchestrator LLM.
  return value.replace(/^Workflow\s+\S+\s+\[(?:scene|job)\]\s+\S[^\n]*\n\n?/, "").trim();
}

/**
 * Failure signatures the sub-agent runtime cannot see from where it stands: an empty placeholder
 * where the answer should be, a provider/HTTP error echoed as the answer, a container that never
 * ran, a leaked channel marker. These override even an explicit success verdict, because that
 * verdict was minted by the same run that produced them.
 */
export function looksLikeStructuralDelegationFailure(value: string): boolean {
  const preview = value.trim().slice(0, 600);
  if (!preview) return false;
  if (/^sub-agent produced no final response\.?$/i.test(preview)) return true;
  if (/<\|channel>\w+/i.test(preview)) return true;
  if (looksLikeProviderErrorEcho(preview)) return true;
  return /\b(container error|containerized delegation failed|sandbox (?:bootstrap|startup|start) failed|bootstrap failed|runtime crash(?:ed)?|terminated unexpectedly)\b/i.test(preview);
}

/**
 * The prose failure sniff over a delegated result. Two kinds of phrase, weighed differently
 * (2026-10-05): statements about the TASK or the RUN ("task cannot be completed", "please provide
 * … to proceed", "delegation limit", "Error: …" as the opening) are failure reports wherever they
 * stand; generic failure vocabulary ("not found", "failed to", "timed out", "incomplete") is just
 * as often the SUBJECT of a good answer ("the first attempt failed to reach the vendor site, so I
 * used the cached datasheet: 12 mA at 3.3 V") and is set aside only when `opts.ownEvidence` says
 * the result carries concrete evidence of its own. That verdict is judged UPSTREAM, where the task
 * is known (tools/sub-agent.ts `delegationEvidence`; see delegationCarriesOwnEvidence): from the
 * text alone, figures echoed from the task ("No results found for the 2 A / 5 V charger query")
 * looked like evidence (adversarial review 2026-10-05).
 */
export function looksLikeDelegatedFailureEvidence(value: string, opts?: { ownEvidence?: boolean }): boolean {
  const preview = value.trim().slice(0, 600);
  if (!preview) return false;
  if (looksLikeStructuralDelegationFailure(preview)) return true;
  return /^error:/i.test(preview)
    || (/\b(no results|not found|unable to|failed to|timed out|cancelled|incomplete)\b/i.test(preview) && opts?.ownEvidence !== true)
    || /\b(max.{0,20}iterations|could not complete|did not complete|cannot complete|cannot proceed|delegation limit|already failed|not permitted|produced no final response|no usable delegated result returned)\b/i.test(preview)
    || /\bis already running via\s+(?:[a-z0-9_:-]*(?:_agent|_coordinator)|researcher|another agent)\b/i.test(preview)
    || /\bNo (?:agents|workflows) matched\b/i.test(preview)
    || /\b(blocker:|missing source data|required .* unavailable|requested .* unavailable|not available in the current workspace|not available in the workspace|could not be fulfilled with exact figures|cannot be generated at this time|please provide the structured json data to proceed|please provide the source data to proceed|please provide .*json data|i need .*structured json.* to proceed|i need .*data to proceed|task cannot be completed|table does not exist|confirmed non-existent|no source provided the specific .* data)\b/i.test(preview);
}

/** The delegation recorded that its result carries its own concrete evidence (tools/sub-agent.ts). */
export function delegationCarriesOwnEvidence(metadata?: Record<string, unknown>): { ownEvidence: boolean } {
  return { ownEvidence: metadata?.["delegationEvidence"] === true };
}

/**
 * Ceiling on execute_plan's model-visible report, and what the collapsed history keeps of the latest
 * one on its own turn (AgentSession.getCollapsedHistory). Deliberately far above the other tools'
 * evidence caps: this one text stands in for every step of a plan, where the others each describe
 * one call. The steps' results take up to REPORTED_RESULTS_TOTAL_CHARS (tools/plan-executor.ts);
 * the rest is room for the report's own sections.
 */
export const PLAN_REPORT_MAX_CHARS = 40_000;
/** The most of a paused fan-out's report the model is shown: a handful of steps and the ways on. */
const STEERING_PAUSE_REPORT_MAX_CHARS = 6_000;

/**
 * An EXPLICIT success verdict: the sub-agent closed with `<final_answer status="success">`, which
 * tools/sub-agent.ts records as `delegationVerdict: "explicit"`. The runtime's own
 * `delegationOutcome` / `delegationSucceeded` are defaults minted on every normally-ending
 * delegation (a five-phrase heuristic over the first 300 characters) and carry no verdict —
 * a result that says "task cannot be completed, please provide the data" arrives with both set.
 */
export function isExplicitDelegationSuccess(metadata?: Record<string, unknown>): boolean {
  return metadata?.["delegationVerdict"] === "explicit" && metadata["delegationOutcome"] === "success";
}

/** Lines listed per block; the rest are counted, not listed. */
const PRODUCED_FILES_MAX_LINES = 6;
const TOOL_FAILURES_MAX_LINES = 4;

// The headers, and how the checks that read a whole frame step past the block, are in
// delegated-run-record.ts.

/** A recorded tool, agent, plan step, engine, tier or model is printed only when it reads as a name: a few tokens, no prose or markup. */
const RECORDED_NAME_RE = /^[\w.:/@+-]+(?: [\w.:/@+-]+){0,5}$/;

function recordedName(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 80 && RECORDED_NAME_RE.test(value) ? value : undefined;
}

/**
 * One line of free text for the block. Defanged, because the block is added AFTER the tool-output
 * guards ran on the result text: a file name or an error line carrying a role or framing marker
 * would otherwise reach the orchestrator intact.
 */
function singleLine(value: string, maxChars: number): string {
  const flat = defangFramingMarkers(value.replace(/[\s\p{Cc}]+/gu, " ")).trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 3).trimEnd()}...`;
}

/**
 * The step is named beside the agent because the agent alone is not an origin in a plan: with three
 * steps given to content_writer, "by content_writer" fits each of them. In the steering lab
 * (2026-12-10) the first of them also wrote another step's text, and the reply said that file came
 * from the step it belonged to.
 */
function producedFileLine(record: ArtifactRecord, frameAgent: string | undefined): string {
  const tool = recordedName(record.sourceTool);
  const agent = recordedName(record.sourceAgent);
  const step = recordedName(record.sourceStep);
  const engine = recordedName(record.engine);
  const tier = recordedName(record.tier);
  const model = recordedName(record.model);
  const origin = [tool, agent && agent !== frameAgent ? `by ${agent}` : "", step ? `in step ${step}` : ""].filter(Boolean).join(" ");
  const details = [
    engine ? `engine ${engine}` : "",
    tier ? `tier ${tier}` : "",
    model ? `model ${model}` : "",
    record.elapsedMs !== undefined ? `${(record.elapsedMs / 1000).toFixed(1)} s` : "",
  ].filter(Boolean).join(", ");
  const qualifiers = [origin, details].filter(Boolean).join("; ");
  return `- ${singleLine(record.ref, 200)}${qualifiers ? ` (${qualifiers})` : ""}`;
}

/** The recorded calls that failed, or with `declined` those the user declined (a Skip, a no to the
 *  approval) or nobody approved, which read as a broken tool when listed among the failures. */
function toolFailureLines(failures: unknown, frameAgent: string | undefined, declined = false): string[] {
  if (!Array.isArray(failures)) return [];
  // A specialist retrying the same call gets one line with a count, not one line per retry.
  const counts = new Map<string, number>();
  for (const entry of failures) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    if ((value["declinedByUser"] === true) !== declined) continue;
    const tool = recordedName(value["tool"]);
    if (!tool) continue;
    const agent = recordedName(value["agent"]);
    const step = recordedName(value["step"]);
    const error = typeof value["error"] === "string" ? singleLine(value["error"], 160) : "";
    // The file it meant to write: nothing was written there, so the reply must not name it as saved.
    const target = typeof value["target"] === "string" && value["target"] ? ` (wanted to write ${singleLine(value["target"], 120)}; nothing was written)` : "";
    const line = `- ${tool}${agent && agent !== frameAgent ? ` by ${agent}` : ""}${step ? ` in step ${step}` : ""}${target}: ${error || "no error text"}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return [...counts].map(([line, count]) => (count > 1 ? `${line} (x${count})` : line));
}

function cappedBlock(header: string, lines: string[], maxLines: number): string {
  if (lines.length === 0) return "";
  const shown = lines.slice(0, maxLines);
  if (lines.length > maxLines) shown.push(`- (+${lines.length - maxLines} more)`);
  return [header, ...shown].join("\n");
}

/**
 * What a delegated run RECORDED, as opposed to what its specialist said: the files it produced,
 * with the tool, engine, tier and model the producing tool wrote down, and the tool calls that
 * failed on the way. Without this the frames carry only the specialist's own account. In f4ebf47b
 * that account named the engine the user had asked for; that call had returned a 404, the file came
 * from the fast tier instead, and the final answer repeated the claim. "" when nothing was recorded.
 *
 * When the run executed code and none of it completed with output (specialistExecutions), the
 * block also says so, and its failed calls are listed as failures: the neutral header's "the run
 * went on after them, so they are not its outcome" is false then (E2E 2026-10-07, seven sandbox
 * runs failed or printed nothing). A run any of whose executions printed gets the block as before,
 * unless it masked figures: a coordinator adds up its specialists' records, so one coder that
 * printed and one that made its figures up read as "1 completed with output", and the partial
 * note still sends the reader to the record above for the masked ones.
 */
export function formatDelegatedRunRecord(metadata?: Record<string, unknown>, runStopLine?: string): string {
  if (!metadata) return "";
  const frameAgent = typeof metadata["agentName"] === "string" ? metadata["agentName"] : undefined;
  const executions = readExecutionRecord(metadata["specialistExecutions"]);
  const noneCompleted = noExecutionCompleted(executions);
  const executionLines = executions && (noneCompleted || unbackedFiguresMasked(executions))
    ? [`- ${executionRecordLine(executions)}`]
    : [];
  return [
    cappedBlock(RUN_STOP_HEADER, runStopLine ? [`- ${runStopLine}`] : [], 1),
    cappedBlock(EXECUTIONS_HEADER, executionLines, 1),
    cappedBlock(
      PRODUCED_FILES_HEADER,
      collectArtifactRecords(metadata).map((record) => producedFileLine(record, frameAgent)),
      PRODUCED_FILES_MAX_LINES,
    ),
    cappedBlock(
      noneCompleted ? TOOL_FAILURES_UNRECOVERED_HEADER : TOOL_FAILURES_HEADER,
      toolFailureLines(metadata["specialistToolFailures"], frameAgent),
      TOOL_FAILURES_MAX_LINES,
    ),
    cappedBlock(TOOL_DECLINES_HEADER, toolFailureLines(metadata["specialistToolFailures"], frameAgent, true), TOOL_FAILURES_MAX_LINES),
  ].filter(Boolean).join("\n");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * C5' (a): how a delegated run was stopped, when a loop stop, the warden or its iteration limit
 * ended it (metadata loopEnforced / wardenStop / terminalState from tools/sub-agent.ts); null for a
 * run no stop ended. One line for the run record, never for the verdict text: the looped call's
 * arguments are the model's own words. Its em dashes become hyphens, because the checks that read
 * a frame without stripping the record key on "— PARTIAL" and "— FAILED".
 */
export function delegatedRunStopLine(metadata?: Record<string, unknown>): string | null {
  if (!metadata) return null;
  const loop = asRecord(metadata["loopEnforced"]);
  const loopTool = recordedName(loop?.["tool"]);
  const loopFact = loop && loopTool && typeof loop["target"] === "string" && typeof loop["repeats"] === "number"
    ? `looped on ${loopTool} ${singleLine(loop["target"], 160).replace(/—/g, "-")} (x${loop["repeats"]})`
    : null;
  if (loopFact && loop?.["endedRun"] === true) return `${loopFact}, and the loop stop ended the run`;
  const warden = asRecord(metadata["wardenStop"]);
  if (warden) {
    return `stopped by the warden (${recordedName(warden["alert"]) ?? "emergency stop"})${loopFact ? `; it had ${loopFact}` : ""}`;
  }
  if (metadata["terminalState"] === "max_iterations") return `used up its iteration limit${loopFact ? `; it had ${loopFact}` : ""}`;
  return null;
}

/** The partial frame's instruction for a run a stop ended. Harness text only: the facts are in the record above it. */
const STOPPED_PARTIAL_NOTE = "IMPORTANT: The specialist was stopped before it finished (how is recorded above). "
  + "Use only the explicit partial evidence below; state what remains unverified or incomplete instead of filling gaps. "
  + "Do NOT delegate again for this task in this turn.";

/**
 * The partial frame's instruction for a run that masked figures it stated without any tool having
 * returned them (agent/figure-provenance.ts). The default partial note says "continue your workflow
 * … Proceed with any dependent tools", which would build the next step on values nothing computed.
 */
const UNBACKED_FIGURES_NOTE = `IMPORTANT: Figures marked ${UNOBSERVED_FIGURE_MARKER} appear in no tool result of this run (see the record above), `
  + "so nothing that ran computed them: do NOT supply, estimate or round values for them; say they could not be computed. "
  + "Do NOT delegate again for this task in this turn.";

export function buildModelVisibleToolResult(
  toolName: string,
  resultText: string,
  metadata?: Record<string, unknown>,
  frameContext?: ToolResultFrameContext,
): string {
  const stop: { line?: string } = {};
  const frame = frameToolResult(toolName, resultText, metadata, stop, frameContext);
  // run_workflow names its files in its own instruction; a second list would repeat them.
  if (toolName === "run_workflow") return frame;
  const record = formatDelegatedRunRecord(metadata, stop.line);
  if (!record) return frame;
  // At the HEAD of the frame, never in the evidence. Every evidence parser (the single-deliverable
  // relay, the failure sniffers, the backstops) reads from the evidence marker on, so it sees the
  // same bytes as before. And the head survives every cap: the 1,600-char evidence cap, the plan
  // report's cap and the head-first cap on collapsed history.
  // record_plan too, once it has folded the plan round and carries the report (isPlanReportResult).
  if (isPlanReportResult(toolName, metadata)) {
    // The plan report has no evidence marker; its first paragraph is the "Plan: N/M" roll-call.
    const end = frame.indexOf("\n\n");
    return end < 0 ? `${frame}\n\n${record}` : `${frame.slice(0, end)}\n\n${record}${frame.slice(end)}`;
  }
  const marker = EVIDENCE_SECTION_RE.exec(frame);
  if (!marker) return frame;
  // Above the frame's IMPORTANT instruction when it has one: that line tells the orchestrator to
  // relay or reproduce "the content below", and the block is not content for the user.
  const head = frame.slice(0, marker.index);
  const important = head.search(/^IMPORTANT:/m);
  const at = important >= 0 ? important : marker.index;
  return `${frame.slice(0, at)}${record}\n${frame.slice(at)}`;
}

function frameToolResult(
  toolName: string,
  resultText: string,
  metadata?: Record<string, unknown>,
  /** Set to the run-stop line when the frame's instruction points at it (the record carries it). */
  stop: { line?: string } = {},
  frameContext?: ToolResultFrameContext,
): string {
  const fallback = truncateForContext(resultText, 600);

  // A fan-out paused for the user's message (agent/steering-checkpoint.ts): its report says what is
  // running and how to carry on, and none of the frames below fits it. The "completed" frames would
  // tell the model to answer from work that is still running, and the fallback would cut the ways on.
  if (metadata?.["steeringCheckpoint"] === true) return truncatePlainText(resultText, STEERING_PAUSE_REPORT_MAX_CHARS);

  // A delegation handed back before anything ran (tools/sub-agent.ts namedToolsHandBack) is no
  // delegated result. Framed as one, "This delegated attempt failed. Report the failure" would keep
  // the caller from giving the step to the agent its text names.
  if (toolName === "delegate_to_agent" && metadata?.["delegationHandedBack"] === true) return truncatePlainText(resultText, 1200);

  if (toolName === "delegate_to_agent" || toolName === "swarm_delegate") {
    const agentName = typeof metadata?.["agentName"] === "string" ? String(metadata["agentName"]) : "delegated agent";
    const attemptedAgents = Array.isArray(metadata?.["attemptedAgents"])
      ? (metadata?.["attemptedAgents"] as unknown[]).map(String).filter(Boolean)
      : [];
    const routingReason = metadata?.["routingReason"] && typeof metadata["routingReason"] === "object"
      ? metadata["routingReason"] as Record<string, unknown>
      : undefined;
    const cleaned = stripPresentationFormatting(stripAgentPrefix(resultText));
    const delegationOutcome = typeof metadata?.["delegationOutcome"] === "string" ? String(metadata["delegationOutcome"]) : undefined;
    const hasInterruptedShape = /Partial progress before interruption:|Recovered evidence snippets from completed tools:/i.test(cleaned);
    const rawWorkspaceToolDump = looksLikeRawWorkspaceToolDump(cleaned);
    const partialHasNoUsableEvidence = agentName !== "computer_use_agent"
      && delegationOutcome === "partial"
      && (
        rawWorkspaceToolDump
        || looksLikeInterruptedDelegationWithoutUsableEvidence(cleaned)
        || (!hasInterruptedShape && looksLikeOrchestrationOnlyEvidence(cleaned))
      );
    // A "partial" outcome whose surfaced content is just a regurgitated
    // provider/HTTP error (e.g. LM Studio HTTP 500 HTML page that the
    // soft-deadline synthesis quoted back) is not a useful partial — the
    // model has no real evidence to relay.  Treat it as an outright
    // failure so the parent assistant gets a clear failure signal and
    // can ask the user to retry instead of trying to synthesize an
    // answer from an HTML error page.
    const partialIsProviderErrorEcho = delegationOutcome === "partial" && looksLikeProviderErrorEcho(cleaned);
    const delegationPartial = delegationOutcome === "partial"
      && !partialIsProviderErrorEcho
      && !partialHasNoUsableEvidence;
    // Only an EXPLICIT verdict beats the prose sniff: a specialist that closed with
    // `<final_answer status="success">` and mentioned a failed attempt on the way is still a
    // success. The runtime's defaulted "success" is not a verdict (see isExplicitDelegationSuccess);
    // trusting it silenced the needs-data / blocker signatures for every completed delegation.
    const reportedSuccess = isExplicitDelegationSuccess(metadata);
    const delegationFailed = rawWorkspaceToolDump
      || delegationOutcome === "failure"
      || partialIsProviderErrorEcho
      || partialHasNoUsableEvidence
      || (!delegationPartial && (
        looksLikeStructuralDelegationFailure(cleaned)
        || (!reportedSuccess && (
          metadata?.["delegationSucceeded"] === false
          || /^error:/i.test(cleaned)
          || looksLikeDelegatedFailureEvidence(cleaned, delegationCarriesOwnEvidence(metadata))
        ))
      ));

    if (agentName === "computer_use_agent") {
      // It can be the list a command printed on somebody's computer, and nothing else of the run holds that.
      const evidence = truncatePlainText(cleaned, effectiveMaxDelegatedResultChars());
      if (delegationFailed) {
        const parts = [
          `Delegated result from ${agentName} — TASK FAILED.`,
          attemptedAgents.length > 1 ? `Attempts: ${attemptedAgents.join(", ")}.` : "",
          routingReason?.["confidence"] ? `Routing confidence: ${String(routingReason["confidence"])}.` : "",
          "IMPORTANT: This delegated attempt failed. Report the failure honestly using only the explicit evidence below.",
          "Do NOT claim the task was completed.",
          "Do NOT invent root causes like connectivity, firewall, permissions, or configuration unless the evidence explicitly says so.",
          "Do NOT delegate again for the same information in this turn.",
          `Observed evidence:\n${evidence || "No usable delegated result returned."}`,
        ].filter(Boolean);
        return parts.join("\n");
      }
      if (delegationPartial) {
        const parts = [
          `Delegated result from ${agentName} — PARTIAL PROGRESS.`,
          attemptedAgents.length > 1 ? `Attempts: ${attemptedAgents.join(", ")}.` : "",
          routingReason?.["confidence"] ? `Routing confidence: ${String(routingReason["confidence"])}.` : "",
          "IMPORTANT: Use the evidence below. State clearly that the desktop run made progress but was interrupted before full completion.",
          "Do NOT ignore the collected evidence.",
          "Do NOT invent root causes like connectivity, firewall, permissions, or configuration unless the evidence explicitly says so.",
          "Do NOT delegate again for the same information in this turn unless the user asks for another attempt.",
          `Observed evidence:\n${evidence || "No usable delegated result returned."}`,
        ].filter(Boolean);
        return parts.join("\n");
      }
      const parts = [
        `Delegated result from ${agentName} — TASK COMPLETED SUCCESSFULLY.`,
        attemptedAgents.length > 1 ? `Attempts: ${attemptedAgents.join(", ")}.` : "",
        routingReason?.["confidence"] ? `Routing confidence: ${String(routingReason["confidence"])}.` : "",
        "IMPORTANT: Relay ALL specific details from the evidence below (names, numbers, sizes, statuses) in your answer. Do NOT omit items, say 'partially visible', or claim information is 'cut off' if the evidence lists it. The evidence is authoritative.",
        "Do NOT delegate again for the same information — it has already been collected.",
        `Observed evidence:\n${evidence || "No usable delegated result returned."}`,
      ].filter(Boolean);
      return parts.join("\n");
    }

    const partialEvidence = rawWorkspaceToolDump ? null : extractUsefulInterruptedDelegationEvidence(cleaned);
    // When the inner agent surfaced its full delegated specialist body via
    // the "Recovered delegated specialist body (full):" marker (Fix 2), the
    // partial evidence IS the actual completed sub-task answer — bump the
    // cap to the long-deliverable budget so it survives wrapping. Otherwise
    // the parent only sees ~1.6 KB of a 13 KB completed answer.
    const partialEvidenceHasFullBody = /Recovered delegated specialist body \(full\):/i.test(cleaned);
    const partialEvidenceCap = partialEvidenceHasFullBody ? 12_000 : 1600;
    const evidence = rawWorkspaceToolDump
      ? formatRawWorkspaceToolDumpFailure()
      : truncatePlainText(partialEvidence ?? cleaned, partialEvidenceCap);
    if (delegationFailed) {
      const parts = [
        `Delegated result from ${agentName} — TASK FAILED.`,
        attemptedAgents.length > 1 ? `Attempts: ${attemptedAgents.join(", ")}.` : "",
        routingReason?.["confidence"] ? `Routing confidence: ${String(routingReason["confidence"])}.` : "",
        "IMPORTANT: This delegated attempt failed. Report the failure honestly using only the explicit evidence below.",
        "Do NOT claim the task was completed or infer extra causes that are not explicitly present in the evidence.",
        `Observed evidence:\n${evidence || "No usable delegated result returned."}`,
      ].filter(Boolean);
      return parts.join("\n");
    }
    if (delegationPartial) {
      const terminalState = typeof metadata?.["terminalState"] === "string" ? String(metadata["terminalState"]) : undefined;
      const timedOut = terminalState === "timeout";
      // C5' (a), orchestration.loopAwareDelegation. c297c5ea: a content_writer that looped 199
      // iterations on one grep came back "completed"/partial and was told "Proceed with any
      // dependent tools", and the same deck got three more builders. A run a stop ended gets the
      // timeout branch's "Do NOT delegate again", with what stopped it in the run record; the
      // verdict line above stays byte-identical for the checks that key on "PARTIAL PROGRESS".
      const stopLine = effectiveOrchestration().loopAwareDelegation === true ? delegatedRunStopLine(metadata) : null;
      if (stopLine) stop.line = stopLine;
      const importantNote = stopLine
        ? STOPPED_PARTIAL_NOTE
        : timedOut
          ? "IMPORTANT: The specialist timed out. Use only the explicit partial evidence below; state what remains unverified or incomplete instead of filling gaps. Do NOT delegate again for this task in this turn."
          : unbackedFiguresMasked(readExecutionRecord(metadata?.["specialistExecutions"]))
            ? UNBACKED_FIGURES_NOTE
            : "IMPORTANT: Use the partial evidence below to continue your workflow. Do NOT treat this as a workflow failure. Proceed with any dependent tools.";
      const parts = [
        `Delegated result from ${agentName} — PARTIAL PROGRESS${timedOut ? " (TIMEOUT)" : ""}.`,
        attemptedAgents.length > 1 ? `Attempts: ${attemptedAgents.join(", ")}.` : "",
        routingReason?.["confidence"] ? `Routing confidence: ${String(routingReason["confidence"])}.` : "",
        importantNote,
        `Observed evidence:\n${evidence || "No usable delegated result returned."}`,
      ].filter(Boolean);
      return parts.join("\n");
    }
    // For long completed deliverables (papers, reports, analyses) and
    // structured tabular/list content (markdown tables, numbered lists with
    // many rows) keep markdown intact and pass the full content so the
    // orchestrator LLM can relay it verbatim. Smaller models are otherwise
    // prone to summarising a 27-row headline table down to 2 rows and
    // appending an invented "(truncated)" marker.
    const tableRowCount = (cleaned.match(/^\s*\|.+\|\s*$/gm) ?? []).length;
    const numberedListCount = (cleaned.match(/^\s*\d{1,3}[.)]\s+\S/gm) ?? []).length;
    const bulletListCount = (cleaned.match(/^\s*[-*+]\s+\S/gm) ?? []).length;
    const looksStructured =
      tableRowCount >= 4 || numberedListCount >= 5 || bulletListCount >= 8;
    const isLongDeliverable = cleaned.length > 2500 || looksStructured;
    const successEvidence = isLongDeliverable
      ? truncatePlainText(stripWorkflowPreamble(stripAgentPrefix(resultText)), effectiveMaxDelegatedResultChars())
      : evidence;
    // A runtime-authored research slice returns gathered EVIDENCE, never the
    // user-facing deliverable — the orchestrator must synthesize the actual
    // answer from it. The VERBATIM instruction (and with it the
    // single-deliverable relay shortcut, which keys on that exact string)
    // shipped a component-spec research dump as the entire answer to a device
    // DESIGN request, skipping synthesis completely (audit b5107ae4).
    const researchSlice = metadata?.["researchSlice"] === true;
    const importantNote = researchSlice
      ? `IMPORTANT: This is gathered research EVIDENCE, not the final deliverable. Write the answer to the user's ORIGINAL request yourself, ${IN_REPLY_LANGUAGE}, covering EVERY part of what they asked. Ground every concrete spec, name, number, and recommendation in this evidence and keep the source URLs for the claims you use. Do NOT paste this report verbatim and do NOT invent values that are not in the evidence.`
      : isLongDeliverable
        ? "IMPORTANT: Present the full content below VERBATIM to the user. Reproduce EVERY row, bullet, list item, table entry, heading, name, number, date, URL, and source exactly as shown. Do NOT summarize, shorten, rephrase, omit any section, collapse rows into 'and others', insert ellipses, or add markers like '(truncated)', '(abgeschnitten)', '(cut off)', '(Zusammenfassung)' — the evidence is the FULL deliverable, not a snippet. Output it exactly as-is, preserving all headings, bullet points, tables, and structure."
        : "IMPORTANT: Relay ALL specific details from the evidence below (names, numbers, values) in your answer. Do NOT paraphrase with different numbers or names. Do NOT add markers like '(truncated)' or '(abgeschnitten)'.";
    const parts = [
      `Delegated result from ${agentName} — TASK COMPLETED.`,
      attemptedAgents.length > 1 ? `Attempts: ${attemptedAgents.join(", ")}.` : "",
      routingReason?.["confidence"] ? `Routing confidence: ${String(routingReason["confidence"])}.` : "",
      // Said here, outside the evidence, so no relay of the evidence repeats it to the user.
      metadata?.["reusedFromSessionMemory"] === true
        ? "This turn had already gathered these findings, so no new run was started for this delegation."
        : "",
      importantNote,
      `Observed evidence:\n${successEvidence || "No usable delegated result returned."}`,
    ].filter(Boolean);
    return parts.join("\n");
  }

  // A folded record_plan carries the same report (orchestration.planRoundFold), and at the 600-char
  // fallback it would lose every step's result the same way.
  if (isPlanReportResult(toolName, metadata)) {
    // THE REPORT IS THE DELIVERABLE. It carries every completed step's result — and a `direct` or
    // `reuse` step's output reaches the model through no other channel, since those run as nested
    // calls inside the tool and never become tool messages of their own. Without a branch here it
    // fell through to the 600-char fallback below, which also collapses newlines: the orchestrator
    // received the roll-call plus a fragment of the first step, cut mid-word, and was told to write
    // the final answer from results it could not see. The executor has already budgeted this text
    // per step and in total; this only bounds the worst case.
    return truncatePlainText(resultText, PLAN_REPORT_MAX_CHARS);
  }

  // A fan-out one of whose runs masked figures (its summed record, tools/sub-agent.ts) gets the
  // partial delegation's note instead of "Relay ALL … numbers": its evidence holds figures that
  // nothing computed, and the record above it says so.
  const fanOutMasked = unbackedFiguresMasked(readExecutionRecord(metadata?.["specialistExecutions"]));

  if (toolName === "parallel_delegate") {
    const succeeded = Number(metadata?.["succeeded"] ?? 0);
    const failed = Number(metadata?.["failed"] ?? 0);
    const taskCount = Number(metadata?.["taskCount"] ?? succeeded + failed);
    const evidence = truncatePlainText(stripPresentationFormatting(resultText), 1600);
    return [
      `Parallel delegation completed. Successful tasks: ${succeeded}/${taskCount}. Failed tasks: ${failed}.`,
      fanOutMasked
        ? UNBACKED_FIGURES_NOTE
        : "IMPORTANT: Relay ALL specific details from the evidence below (names, numbers, values, statuses) in your answer. Do NOT replace them with guessed details.",
      `Observed evidence:\n${evidence || "No usable delegated result returned."}`,
    ].join("\n");
  }

  if (toolName === "run_task_graph") {
    const completed = Array.isArray(metadata?.["completed"]) ? (metadata?.["completed"] as unknown[]).length : 0;
    const failed = Array.isArray(metadata?.["failed"]) ? (metadata?.["failed"] as unknown[]).length : 0;
    const blocked = Array.isArray(metadata?.["blocked"]) ? (metadata?.["blocked"] as unknown[]).length : 0;
    const evidence = truncatePlainText(stripPresentationFormatting(resultText), 1600);
    const taskGraphStatus = failed > 0 || blocked > 0
      ? `Task graph finished with incomplete status. Nodes completed: ${completed}. Failed: ${failed}. Blocked: ${blocked}.`
      : `Task graph completed. Nodes completed: ${completed}. Failed: ${failed}. Blocked: ${blocked}.`;
    return [
      taskGraphStatus,
      fanOutMasked
        ? UNBACKED_FIGURES_NOTE
        : "IMPORTANT: Relay ALL specific details from the evidence below (task states, selected agents, values) in your answer. Do NOT replace them with guessed details.",
      `Observed evidence:\n${evidence || "No usable task-graph result returned."}`,
    ].join("\n");
  }

  if (toolName === "run_workflow") {
    // No saved workflow matched (a routing miss, not a completed run and not a failure):
    // relay the tool's routing guidance verbatim instead of the "Workflow completed.
    // Executed steps" framing, so the model delegates rather than treating it as
    // executed evidence (audit bd3d60dc).
    if (metadata?.["workflowNotFound"] === true) {
      return resultText.trim() || "No saved workflow matched this request. Delegate to mission_coordinator or answer the user directly.";
    }
    const workflowName = typeof metadata?.["workflowName"] === "string" ? String(metadata["workflowName"]) : "workflow";
    const workflowType = typeof metadata?.["workflowType"] === "string" ? String(metadata["workflowType"]) : "workflow";
    const blocked = metadata?.["blocked"] === true;
    const stepCount = Number(metadata?.["stepCount"] ?? 1);
    const executedSteps = Number(metadata?.["executedSteps"] ?? stepCount);
    // Artifact-bearing completion: the deliverables are FILES attached to the
    // turn, not chat text. Without this pivot the model relays the document
    // body verbatim and ships its truncated head as the final answer
    // (audit 2445da2e: 1600 chars of the paper's TOC ending in "…" while the
    // real paper/deck/notes sat in the attachments).
    const workflowArtifactPaths = Array.isArray(metadata?.["artifacts"])
      ? (metadata["artifacts"] as Array<Record<string, unknown>>)
        .filter((artifact) => !isScreenshot(artifact))
        .map((artifact) => typeof artifact["outputPath"] === "string" ? String(artifact["outputPath"]) : (typeof artifact["filename"] === "string" ? String(artifact["filename"]) : ""))
        .filter(Boolean)
      : [];
    const completedInstruction = workflowArtifactPaths.length > 0
      ? `IMPORTANT: The workflow's deliverables were SAVED AS FILES and are attached to this message. Write the final answer ${IN_REPLY_LANGUAGE}: answer any question the request asked, with the specific facts from the evidence below; list each attached file below with a one-line description; when the files themselves are what was asked for, keep the reply to that list; note anything marked incomplete. Do NOT paste the files' contents into your answer. Do NOT start fresh ad hoc delegation or rerun research for the same request.\n`
        + `Artifact files (already attached):\n${workflowArtifactPaths.map((path) => `- ${path}`).join("\n")}`
      : "IMPORTANT: Treat this as executed workflow output, not a plan. Relay the concrete evidence below and do not claim extra steps were run. Do NOT start fresh ad hoc delegation, create_ephemeral_agent, or rerun research for the same request in this turn unless the workflow evidence itself identifies one smallest corrective follow-up.";
    const head = [
      `Workflow ${workflowName} [${workflowType}] ${blocked ? "blocked" : "completed"}. Executed steps: ${executedSteps}/${stepCount}.`,
      blocked
        ? "IMPORTANT: This workflow did not complete. Treat the evidence below as a failure report, not as completed research. Do NOT jump straight to drafting-only agents like paper_author or summarizer unless earlier evidence was already collected successfully."
        : completedInstruction,
      "Observed evidence:\n",
    ].join("\n");
    // The run's answer is the evidence, not a summary of it: kept as the steps wrote it, newlines
    // and table rows intact, up to what the turn's allowance leaves after the header. A cut is from
    // the middle, so the last step's section at the end stays, with a line saying how much is
    // missing there. The tool's own "Workflow … completed." line would only repeat the header. A call
    // that ran no workflow keeps the 1,600 characters it had.
    const answer = stripPresentationFormatting(stripWorkflowPreamble(resultText));
    if (!isWorkflowRunResult(toolName, metadata)) {
      return `${head}${truncatePlainText(answer, 1600) || "No usable workflow result returned."}`;
    }
    const shown = frameContext?.workflowShown;
    const allowance = workflowRunResultAllowance(shown?.chars ?? 0);
    const held = holdToBudget(answer, Math.max(0, allowance - head.length), frameContext?.runtimeNote, { keepEnd: true });
    const framed = `${head}${held || "No usable workflow result returned."}`;
    if (shown) shown.chars += framed.length;
    return framed;
  }

  if (toolName === "create_ephemeral_agent") {
    const agentName = typeof metadata?.["agentName"] === "string" ? String(metadata["agentName"]) : "ephemeral agent";
    const rejectedTools = Array.isArray(metadata?.["rejectedTools"]) ? (metadata?.["rejectedTools"] as unknown[]).map(String).filter(Boolean) : [];
    const evidence = truncatePlainText(stripPresentationFormatting(stripAgentPrefix(resultText)), 1600);
    const failed = looksLikeDelegatedFailureEvidence(evidence);
    return [
      `Ephemeral agent ${agentName} ${failed ? "failed" : "completed"}.`,
      rejectedTools.length > 0 ? `Rejected tools: ${rejectedTools.join(", ")}.` : "",
      failed
        ? "IMPORTANT: This ephemeral-agent attempt failed. Report the failure honestly using only the explicit evidence below. Do NOT claim the task was completed or delegated successfully."
        : "IMPORTANT: Relay ALL specific details from the evidence below in your answer.",
      `Observed evidence:\n${evidence || "No usable ephemeral-agent result returned."}`,
    ].filter(Boolean).join("\n");
  }

  if (toolName === "search_agents") {
    const evidence = truncatePlainText(stripPresentationFormatting(resultText), 1600);
    return [
      "Agent routing suggestions only. No delegation has happened yet.",
      "IMPORTANT: Treat this as candidate-selection guidance, not as proof that any task was routed or executed.",
      "If this turn ends without a completed delegate_to_agent call, do NOT tell the user that work was routed to any suggested agent.",
      `Observed evidence:\n${evidence || "No routing suggestions returned."}`,
    ].join("\n");
  }

  if (toolName === "search_workflows") {
    const evidence = truncatePlainText(stripPresentationFormatting(resultText), 1600);
    return [
      "Workflow catalog suggestions only. No workflow has been executed yet.",
      "IMPORTANT: Treat this as reusable-workflow discovery, not as proof that any scene or job ran.",
      "If this turn ends without a completed run_workflow call, do NOT tell the user that a workflow was executed.",
      "If concrete matches were returned, prefer run_workflow next instead of delegate_to_agent or other ad hoc orchestration.",
      `Observed evidence:\n${evidence || "No workflow matches returned."}`,
    ].join("\n");
  }

  if (toolName === "list_agents") {
    const evidence = truncatePlainText(stripPresentationFormatting(resultText), 1600);
    return [
      "Agent search results only. No delegation has happened yet.",
      "IMPORTANT: Treat this as candidate-selection guidance, not as proof that any task was routed or executed.",
      "If this turn ends without a completed delegate_to_agent call, do NOT tell the user that work was routed to any suggested agent.",
      `Observed evidence:\n${evidence || "No agent candidates returned."}`,
    ].join("\n");
  }

  // Informational capability directory the user explicitly asked for — relay it
  // in full (generously capped) instead of the small generic fallback. The full
  // list is below; explicitly tell the model not to abbreviate or claim
  // truncation (the slow local model otherwise lists only the first few).
  if (toolName === "agent_catalog") {
    return [
      "Complete specialist agent directory below — it is NOT truncated.",
      "If the user asked which agents exist or what they can do, list EVERY entry below. Do NOT abbreviate, sample, summarize to a few, or claim the list was cut off.",
      truncatePlainText(resultText, 12_000),
    ].join("\n");
  }

  // Retrieved passages are the evidence itself, not a summary of work done elsewhere: kept as the
  // tool wrote them, up to what the turn's retrieval budget allows them, instead of the
  // 600-character fallback below.
  if (isRetrievalEvidenceResult(toolName)) {
    const shown = frameContext?.retrievalShown;
    const allowance = retrievalEvidenceAllowance(shown?.chars ?? 0, shown?.budget);
    const framed = frameKeyedExcerpts(resultText, metadata, allowance, shown, frameContext?.runtimeNote)
      ?? holdToBudget(resultText, allowance, frameContext?.runtimeNote);
    if (shown) shown.chars += framed.length;
    return framed;
  }

  // A knowledge-base worker's report is a delegated result whose own first line already tells the
  // model to relay it as-is: kept as the tool wrote it, up to the budget of a delegated result relayed
  // verbatim, instead of the 600-character fallback below. It is not retrieved passages, so it does
  // not draw on the turn's retrieval budget. Nor does it get delegate_to_agent's prose failure sniff:
  // the tool judged the worker's run itself. A worker that could not run is no report: its "Error: …"
  // result carries whatever the worker emitted, a partial transcript or a provider's error page, and
  // no metadata, so it stays on the fallback, as it was before the report had a frame of its own.
  if (isKnowledgeBaseWorkerReport(toolName, metadata)) {
    return holdToBudget(resultText, knowledgeBaseWorkerReportMaxChars(), frameContext?.runtimeNote);
  }

  return fallback;
}
