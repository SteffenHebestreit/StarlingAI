/**
 * CONTINUING AN ANSWER THE OUTPUT CAP CUT IN HALF.
 *
 * On a local model with thinking on, the reasoning and the answer share one max_tokens budget, so a
 * long answer (a patient history, a letter, a report) can end mid-word with finishReason "length".
 * The turn runtime continues such an answer for the main assistant (runtime.ts
 * continueLengthLimitedResponse). A delegated sub-agent's answer was not continued: the cut text
 * went to the coordinator, and a relayed answer to the person, as if it were complete. Measured in
 * a downstream fork on 2026-12-04: an agent writing a patient history (thinking on, maxTokens 6144)
 * ended its answer mid-word ("auf W").
 *
 * Only a cut by the output cap is continued. A deadline, a transport failure or a reasoning burn
 * marks the response itself (LLMResponse.truncatedBy), and each of those has its own handling: a
 * continuation would run past the deadline or feed a loop.
 */
import type { LLMMessage, LLMResponse, LLMUsage } from "../providers/lmstudio.js";

/** Longest overlap looked for when a continuation repeats the end of the text so far. */
export const MAX_CONTINUATION_OVERLAP_CHARS = 400;

/** The instruction a continuation call ends with. */
export const CONTINUE_CUT_ANSWER_INSTRUCTION = [
  "Your previous answer was cut off by the output limit.",
  "Continue it exactly where it stopped and return only the missing rest.",
  "Do not restart the answer, do not repeat earlier text, do not add a new introduction, and do not call tools.",
].join(" ");

/**
 * Appends a continuation to the text so far, dropping a repeat of the text's end at the start of the
 * continuation (models often restart the last words).
 */
export function appendNonDuplicatedContinuation(existing: string, continuation: string): string {
  if (!continuation) return existing;
  if (!existing) return continuation;
  if (existing.endsWith(continuation)) return existing;

  const maxOverlap = Math.min(existing.length, continuation.length, MAX_CONTINUATION_OVERLAP_CHARS);
  for (let size = maxOverlap; size > 0; size -= 1) {
    if (existing.slice(-size) === continuation.slice(0, size)) {
      return `${existing}${continuation.slice(size)}`;
    }
  }

  return `${existing}${continuation}`;
}

/** A text answer (no tool call) that the output cap cut: finishReason "length", not cut by a deadline, the transport or a reasoning burn. */
export function cutByOutputCap(response: LLMResponse): boolean {
  return response.finishReason === "length"
    && response.tool_calls.length === 0
    && (response.truncatedBy === undefined || response.truncatedBy === "output_budget");
}

export type ContinuationEnd =
  /** The answer was not cut by the output cap (or had no text): nothing to do. */
  | "not_cut"
  /** A continuation finished the answer. */
  | "complete"
  /** Still cut after the last attempt. */
  | "attempts"
  /** Stopped, cancelled or past the deadline: no further call. */
  | "stopped"
  /** A continuation call failed; the text so far stands. */
  | "failed"
  /** A continuation returned no text; the text so far stands. */
  | "no_progress";

export interface ContinuedAnswer {
  /** The answer with every continuation appended (the original response when nothing was continued). */
  response: LLMResponse;
  /** Continuation calls made. */
  calls: number;
  /** What the continuation calls cost, for the caller's usage totals (the original response is not in it). */
  usage: LLMUsage;
  end: ContinuationEnd;
}

export interface ContinueCutAnswerOptions {
  response: LLMResponse;
  /** The messages of one continuation call, given the answer so far. */
  messagesFor(partial: string): LLMMessage[];
  /** One continuation call. Tool calls in its response are ignored. */
  call(messages: LLMMessage[]): Promise<LLMResponse>;
  maxAttempts: number;
  /** True when no further call may start (stop requested, cancelled, deadline reached). */
  stopped(): boolean;
}

/**
 * Continues a text answer the output cap cut, at most `maxAttempts` times. Never throws: a failed
 * call ends the continuation and the text so far stands.
 */
export async function continueCutAnswer(options: ContinueCutAnswerOptions): Promise<ContinuedAnswer> {
  let response = options.response;
  const usage: LLMUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let calls = 0;
  if (!cutByOutputCap(response) || !(response.content ?? "").trim()) {
    return { response, calls, usage, end: "not_cut" };
  }
  for (let attempt = 0; attempt < options.maxAttempts; attempt += 1) {
    if (!cutByOutputCap(response)) break;
    if (options.stopped()) return { response, calls, usage, end: "stopped" };
    const partial = response.content ?? "";
    let next: LLMResponse;
    try {
      next = await options.call(options.messagesFor(partial));
    } catch {
      return { response, calls, usage, end: options.stopped() ? "stopped" : "failed" };
    }
    calls += 1;
    usage.promptTokens += next.usage.promptTokens;
    usage.completionTokens += next.usage.completionTokens;
    usage.totalTokens += next.usage.totalTokens;
    const chunk = next.content ?? "";
    if (!chunk.trim()) return { response, calls, usage, end: "no_progress" };
    response = {
      ...response,
      content: appendNonDuplicatedContinuation(partial, chunk),
      tool_calls: [],
      usage: {
        promptTokens: response.usage.promptTokens + next.usage.promptTokens,
        completionTokens: response.usage.completionTokens + next.usage.completionTokens,
        totalTokens: response.usage.totalTokens + next.usage.totalTokens,
      },
      finishReason: next.finishReason,
      truncatedBy: next.truncatedBy,
    };
    if (response.truncatedBy === undefined) delete response.truncatedBy;
  }
  // A continuation the deadline or the transport cut is not a finished answer either.
  const end: ContinuationEnd = cutByOutputCap(response) ? "attempts" : response.finishReason === "length" ? "stopped" : "complete";
  return { response, calls, usage, end };
}
