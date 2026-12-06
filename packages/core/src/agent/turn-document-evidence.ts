/**
 * What the turn has read from its documents so far, for a specialist the runtime dispatches on the
 * turn's behalf.
 *
 * A specialist starts from its task and its context alone: it does not see the conversation, and
 * not every specialist can search the documents itself (quality_supervisor reads the workspace and
 * the shared facts, nothing else). When the turn loop hands a plan on at a loop brake
 * (tools/plan-executor.ts planContinuationAfterLoopBrake), the step the orchestrator did itself was
 * reading the attachment, and its result is what the orchestrator saw: the [DOCUMENT CONTEXT]
 * excerpts the turn started with and the results of its own retrieval calls. That text goes to the
 * dispatched steps beside their task (ToolContext.delegationDocuments), never into the call's
 * arguments, which the history and the audit keep after the turn.
 */
import { currentTurnStartIndex } from "./turn-boundary.js";
import { isRetrievalEvidenceResult } from "./turn-tool-contribution.js";

const DOCUMENT_CONTEXT_PREFIX = "[DOCUMENT CONTEXT]";
/** The most the evidence carries; the head is kept, which is where the turn's reading began. */
export const TURN_DOCUMENT_EVIDENCE_MAX_CHARS = 30_000;
const LEAD = "[WHAT THE TURN HAS READ FROM THE USER'S DOCUMENTS — the excerpts the orchestrator retrieved before this step; use them as the document's content]";

interface HistoryMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; function?: { name?: string; arguments?: string } }>;
  metadata?: Record<string, unknown> | undefined;
}

function queryOf(rawArguments: string | undefined): string {
  if (!rawArguments) return "";
  try {
    const parsed = JSON.parse(rawArguments) as Record<string, unknown>;
    const query = parsed["query"];
    return typeof query === "string" ? query.replace(/\s+/g, " ").trim().slice(0, 160) : "";
  } catch {
    return "";
  }
}

/** The turn's document evidence, or undefined when it read nothing from documents. */
export function turnDocumentEvidence(
  history: readonly HistoryMessage[],
  maxChars = TURN_DOCUMENT_EVIDENCE_MAX_CHARS,
): string | undefined {
  const turn = history.slice(currentTurnStartIndex(history) + 1);
  const calls = new Map<string, { name: string; query: string }>();
  const parts: string[] = [];
  for (const message of turn) {
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const name = call.function?.name ?? "";
        if (call.id && isRetrievalEvidenceResult(name)) calls.set(call.id, { name, query: queryOf(call.function?.arguments) });
      }
      continue;
    }
    const content = typeof message.content === "string" ? message.content.trim() : "";
    if (!content) continue;
    if (message.role === "system" && content.startsWith(DOCUMENT_CONTEXT_PREFIX)) {
      parts.push(content);
      continue;
    }
    if (message.role !== "tool" || !message.tool_call_id) continue;
    const call = calls.get(message.tool_call_id);
    if (!call || /^Error:/i.test(content)) continue;
    // A search that found nothing says so in a line; it is no excerpt.
    if (message.metadata?.["hits"] === 0) continue;
    parts.push(`[${call.name}${call.query ? `: ${call.query}` : ""}]\n${content}`);
  }
  if (parts.length === 0) return undefined;
  const text = `${LEAD}\n\n${parts.join("\n\n")}`;
  return text.length <= maxChars
    ? text
    : `${text.slice(0, maxChars).trimEnd()}\n[… ${text.length - maxChars} more characters of retrieved excerpts not included]`;
}
