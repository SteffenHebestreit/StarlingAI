/**
 * INPUT bound for the sub-agent conversation.
 *
 * The sub-agent history array is append-only and nothing ever shrank it — unlike the
 * orchestrator's Session, the sub-agent path had no trimmer, no compaction and no
 * context-window check at all. That is the path on which the output truncations were
 * measured: the completion budget is now DERIVED from what the prompt leaves free
 * (providers/lmstudio.ts computeOutputTokenBudget), so an unbounded history first
 * starves that budget and then overflows the served window.
 *
 * TWO bounds live here, and they answer different questions.
 *
 * 1. The DROP loop below is the overflow guard. It only runs once the request no
 *    longer fits computePromptTokenBudget. Measured on run 3959f3ac (backend_coder,
 *    13 iterations): contextWindow 131072 → budget
 *      max(⌊131072×0.5⌋, min(⌊131072×0.75⌋, 131072 − 10486 − 8192)) = 98_304 tokens,
 *    while the LAST iteration's prompt was ≈30_700 tokens — 3.2× under the threshold.
 *    So it never fired, and no `sub_agent_history_trimmed` row exists for that run.
 *    That is CORRECT behaviour for an overflow guard and it is not the thing to tune:
 *    lowering the budget to "make it fire" trades a wall-clock problem for a lost-
 *    context one, and splicing at index 1 destroys the KV prefix on every pass.
 *
 * 2. The DIGEST pass is the wall-clock bound, and it runs in BATCHES. Fitting the
 *    window says nothing about what the prompt COSTS — but on a prefix-caching backend
 *    the cost is not the bytes re-SENT, it is the bytes re-PREFILLED. Audit log 9-13
 *    Sept 2026, 11 reconstructed sub-agent runs, 141 mid-run calls: warm 40-49K-token
 *    prompts reached first token in 1.1-1.4 s (0.02-0.06 ms/token), while on 32 of the
 *    141 calls the prompt SHRANK between adjacent calls of one run (19_082 → 14_556
 *    tokens between messages 23 and 25) and every one of those paid a cold TTFT of
 *    10-16 s at the measured 1.1 ms/token cold rate — although the model had already
 *    seen everything but the new messages. The mechanism was this pass running
 *    unconditionally: the fresh window slides one turn per iteration, so it rewrote
 *    whatever had just left the window EVERY iteration, a mid-prefix mutation that
 *    re-prefills everything behind it (the fresh window itself, typically 8-16K tokens
 *    of fetched pages). Of the 49 worst mid-run calls (>6 s beyond append cost), 17
 *    were these rewrites: 206 s. So the pass is a dry run until the stale mass it would
 *    remove reaches DIGEST_BATCH_MIN_CHARS, and then digests EVERY stale candidate in
 *    one request — the prefix breaks once per batch, not once per iteration.
 *    What it removes is unchanged. Run 3959f3ac (backend_coder, 13 completions,
 *    238_357 cumulative prompt tokens, ≈60 s per iteration at chunkCount 0) had two
 *    classes dominate, and neither is bounded anywhere else:
 *      • one read_file result of 25_929 chars (≈8_643 tokens at 3.0 chars/token) that
 *        slid under MAX_TOOL_RESULT_CHARS (32_768) untouched and was then re-sent
 *        verbatim for the remaining ~10 iterations;
 *      • the agent's OWN emitted file bodies, echoed back as write_file/edit_file
 *        `tool_calls[].arguments` on the assistant messages — the largest class for a
 *        builder, and previously unclampable at any size (the clamp below refuses any
 *        message that is not `role: "tool"`).
 *    Both are STALE by construction: the agent has already acted on them, and the
 *    bytes still exist on disk where read_file can fetch them back. Digesting them
 *    stops the prompt growing monotonically with build size — in a batch, on the
 *    iteration the stale mass crosses the threshold, not on the iteration each of them
 *    went stale. (Carried warm, a 25K-char read costs ≈0.2-0.5 s per iteration; the
 *    rewrite that removes it costs 8-16 s once.)
 *
 * BOTH runners call this. agent/sub-agent.ts runs in-process; agent/container-entrypoint.ts
 * runs inside the agent-worker image, and that is where most delegated runs actually execute
 * (`agents.defaultContainerized` defaults true and 22 workspace agents declare no container
 * flag). While the entrypoint composed its own `[{role:"system"}, ...history]` without this
 * pass, the bound below was absent from exactly the path the run above was measured on.
 *
 * The digest is pure string work — no model call. Compaction that costs an inference
 * competes with the wall clock it exists to protect.
 *
 * Cost it is honest about: rewriting a message at position k breaks the provider's KV
 * prefix from k onward for ONE request. Thereafter the prefix is stable again AND
 * smaller, so a single re-prefill buys a permanently cheaper tail — which is why the
 * fresh window below exists (nothing the agent just did is ever rewritten), why the
 * digest is idempotent (a digested message is never rewritten a second time), and why
 * it is batched (one break per DIGEST_BATCH_MIN_CHARS of stale mass, never one per
 * message that went stale).
 */
import {
  computePromptTokenBudget,
  estimatePromptTokensForRequest,
  PROMPT_ESTIMATE_CHARS_PER_TOKEN,
  type LLMMessage,
  type LLMToolDef,
} from "../providers/lmstudio.js";
import { readableBrowserAnswer } from "../tools/result-shaping.js";
import type { PageTextTool } from "./sub-agent-interruption.js";

/** Bound for a tool result that survives trimming because it is the last evidence. */
const MAX_PINNED_TOOL_RESULT_CHARS = 4_000;
const TOOL_RESULT_CLAMP_MARKER = "\n… [truncated — this tool result was clamped to fit the context window]";

/** How many of the agent's own tool-calling turns stay verbatim, newest first.
 *  2, not 1: an agent routinely reads in one turn and edits against what it read in
 *  the next, so the result it is actively working from must survive a full round trip.
 *  Everything older it has already acted on. */
export const FRESH_TOOL_TURNS = 2;

/** Stale mass (chars the digest would remove, summed over every stale candidate) below
 *  which the pass is DEFERRED. ≈13K tokens at 3 chars/token.
 *
 *  What the two measured numbers actually trade, stated honestly: one digest is one
 *  mid-prefix mutation and it re-prefills everything behind it — the fresh window,
 *  typically 8-16K tokens of fetched pages, ≈8-16 s at the measured 1.1 ms/token cold
 *  rate — while re-sending 13K tokens of stale bytes warm costs ≈0.4 s per ITERATION
 *  (0.02-0.06 ms/token). So a 40K batch repays its own break only after ≈20-40 further
 *  iterations, and run 3959f3ac — the run this is calibrated on — made 13 completions
 *  in total. On a short run a single batch is NOT wall-clock-positive, and this comment
 *  used to claim it was.
 *
 *  The threshold sits here for the OTHER reason the pass exists: the digest bounds
 *  prompt GROWTH, and the completion budget is derived from what the prompt leaves free
 *  (providers/lmstudio.ts computeOutputTokenBudget), so unbounded stale mass starves the
 *  output budget and then overflows the window. 40K chars ≈13K tokens is the point where
 *  that matters and where one break is a price worth paying for it; below it the bytes
 *  are cheap to carry AND harmless to the budget, so the pass stays a dry run. */
export const DIGEST_BATCH_MIN_CHARS = 40_000;

/** Bound a STALE tool result is digested to. Head+tail, because a file read's last
 *  lines ("does it still close?") are evidence as much as its first. Sized so a
 *  digested result is comfortably under the threshold that selected it — that, not a
 *  sentinel scan, is what makes the pass idempotent across iterations. */
export const MAX_STALE_TOOL_RESULT_CHARS = 2_000;
const STALE_RESULT_HEAD_CHARS = 1_200;
const STALE_RESULT_TAIL_CHARS = 400;

/**
 * A WEB PAGE IS NOT A FILE ON DISK.
 *
 * The digest above rests on the bytes still being where read_file can fetch them back. A page
 * the run fetched, searched or opened in the browser is not: getting it back is another request,
 * and in the browser another navigation, which replaces the page the tab shows. Harness lab
 * 2026-12-14, a browser agent reading a category over three pages: a page's Playwright answer is
 * ~29K chars, so by the third page the first had left the fresh window and was cut to its first
 * 1,200 chars (the code line, the URL and the site header: no product) with a pointer at
 * read_file. The agent navigated back to read it again, which pushed the next page out, 13-23
 * navigations per run; of 19 runs, the 16 that had a digest answered right once.
 *
 * So a stale page is digested to its TEXT: a browser answer loses its yaml tree, refs and link
 * targets (readableBrowserAnswer — refs are for clicking on a page the tab has usually left, and a
 * snapshot of the tab gives fresh ones), not the page's words. That first page, held at the
 * 32,768-char result cap, became 2,198 chars: the 17 books and prices the cap had left it, and the
 * cap's notice that its middle is missing. Text over STALE_PAGE_TEXT_CHARS keeps its start and end
 * within that bound, under a note that does not name read_file. A page's text is ~3K tokens at the bound,
 * ≈0.1 s per iteration to carry warm; the re-navigation it saves costs a model call each.
 */
export const STALE_PAGE_TEXT_CHARS = 8_000;
const STALE_PAGE_HEAD_CHARS = 6_000;
const STALE_PAGE_TAIL_CHARS = 1_500;

/** A stale `tool_calls[].arguments` payload is digested per STRING VALUE, so the
 *  short fields stay intact — `path`, `action`, and the `old_string` anchor an
 *  edit_file was aimed at remain readable, only the file BODY goes. Anything at or
 *  under MIN is left alone (a whole small file is cheap and occasionally load-bearing);
 *  anything above keeps KEEP chars. KEEP + marker ≪ MIN keeps it idempotent. */
const STALE_ARG_VALUE_MIN_CHARS = 800;
const STALE_ARG_VALUE_KEEP_CHARS = 240;

/**
 * A DELEGATED DELIVERABLE IS NOT A STALE FILE READ.
 *
 * Everything else this pass shrinks can be recovered — the digest even says how ("re-read the
 * source"). A completed sub-agent's answer can not: it lives in this array and nowhere else,
 * and three separate salvage paths relay it verbatim to the caller when the run runs out of
 * time, each gated on the body still being at least PASSTHROUGH_DELEGATION_MIN_BYTES. Digested
 * to ~1,750 chars it falls under that bar, so a coordinator that delegated, made two more tool
 * calls and then hit its deadline handed back a snippet instead of the specialist's work —
 * exactly the loss the passthrough was built to prevent, and with a recovery instruction that
 * points at a file that does not exist.
 *
 * So a delegation result is exempt from the wall-clock digest. It is not exempt from the
 * overflow DROP below: when the prompt genuinely does not fit, dropping the oldest messages is
 * still correct, and the salvage paths read the newest delegation anyway.
 */
const DELEGATION_RESULT_PREFIX_RE = /^\s*(Delegated result from|Parallel delegation completed|Task graph (completed|finished))/i;

/** Drops the OLDEST messages after the first — the task statement is pinned — until the
 *  estimate fits, always keeping the last `minKeep`. An assistant message carrying
 *  tool_calls is dropped together with the tool results that answer it: splitting the
 *  pair produces a request that strict chat templates reject. Mutates in place.
 *
 *  The budget comes from providers/lmstudio.ts computePromptTokenBudget — the same
 *  bound, in the same token unit, that the orchestrator's Session trimmer uses, so
 *  both paths leave the provider the headroom it needs to derive a usable max_tokens. */
export function trimSubAgentHistory(
  history: LLMMessage[],
  opts: {
    systemPromptChars: number;
    tools: readonly LLMToolDef[];
    contextWindow: number;
    minKeep?: number;
    /** Which tools' results are web pages (STALE_PAGE_TEXT_CHARS): tools/agent-routing.ts
     *  isWebReachingToolName in both runners, passed in so this module stays free of its imports. */
    pageTextTool: PageTextTool;
  },
): {
  dropped: number;
  clamped: number;
  digested: number;
  /** Chars the digest actually removed this call (0 when it did not run). */
  digestedStaleChars: number;
  /** Which trigger fired, or null when the pass was a dry run. The two are not the same
   *  event: "batch" is the healthy one break per DIGEST_BATCH_MIN_CHARS of stale mass,
   *  while "overflow" is the exception below the threshold — and on a small-window model
   *  the exception fires EVERY iteration on whatever just went stale, which is one prefix
   *  break per iteration, i.e. exactly the cost this unit was written to remove. Without
   *  the trigger on the row the log cannot tell that pathology from a healthy 40K batch. */
  digestTrigger: "batch" | "overflow" | null;
  deferredStaleChars: number;
} {
  const minKeep = opts.minKeep ?? 6;
  const budget = computePromptTokenBudget(opts.contextWindow);
  const systemTokens = Math.ceil(opts.systemPromptChars / PROMPT_ESTIMATE_CHARS_PER_TOKEN);
  const fits = (): boolean =>
    systemTokens + estimatePromptTokensForRequest(history, opts.tools) <= budget;

  // Wall-clock bound first, in BATCHES. The digest is a dry run until the stale mass it
  // would remove reaches DIGEST_BATCH_MIN_CHARS; then every candidate goes in one pass,
  // so the KV prefix breaks once per batch instead of once per iteration (the fresh
  // window slides one turn per iteration, so an unconditional pass rewrote a message —
  // and re-prefilled the whole window behind it — every single time). The overflow path
  // is the exception: when the request does not fit, digest before DROPPING outright.
  const plan = planStaleDigest(history, opts.pageTextTool, STALE_PAGE_TEXT_CHARS);
  const rewritten = new Set<LLMMessage>();
  let digestedStaleChars = 0;
  let digestTrigger: "batch" | "overflow" | null = null;
  let deferredStaleChars = 0;
  if (plan.pendingStaleChars > 0 && (plan.pendingStaleChars >= DIGEST_BATCH_MIN_CHARS || !fits())) {
    // The plan is a dry run of the same pure string work apply() performs, so its
    // pendingStaleChars IS the mass removed — reported, not re-measured.
    digestTrigger = plan.pendingStaleChars >= DIGEST_BATCH_MIN_CHARS ? "batch" : "overflow";
    digestedStaleChars = plan.pendingStaleChars;
    for (const message of plan.apply()) rewritten.add(message);
  } else {
    deferredStaleChars = plan.pendingStaleChars;
  }
  // Still over the window with the pages' text kept: cut that text to a file read's bound before
  // the drop loop below takes whole pages out — what this pass did with them before pages kept
  // their text, so a small-window model loses no more than it did.
  if (!fits()) {
    const tight = planStaleDigest(history, opts.pageTextTool, MAX_STALE_TOOL_RESULT_CHARS);
    if (tight.pendingStaleChars > 0) {
      digestTrigger = "overflow";
      digestedStaleChars += tight.pendingStaleChars;
      for (const message of tight.apply()) rewritten.add(message);
    }
  }
  // A message both passes rewrote is one message rewritten.
  const digested = rewritten.size;

  let dropped = 0;
  while (history.length > minKeep && !fits()) {
    // The LAST surviving tool result is evidence, not filler: both deadline-synthesis
    // paths (agent/sub-agent.ts attemptTimeoutSynthesis / attemptPreDeadlineSynthesis)
    // bail out unconditionally when the history holds no `role: "tool"` message, so
    // trimming the final one turns a 20-iteration run that hits its deadline into a
    // bare interrupted scaffold. A block that would remove it is SKIPPED (not a stop —
    // stopping there would strand the whole rest of the history above the budget); the
    // pinned result is clamped below if it is itself what no longer fits.
    let index = 1;
    let progressed = false;
    while (index <= history.length - minKeep) {
      const span = dropSpan(history, index);
      if (span === 0) break;
      if (dropKeepsAToolResult(history, index, span)) {
        history.splice(index, span);
        dropped += span;
        progressed = true;
        break;
      }
      index += span;
    }
    if (!progressed) break;
  }

  // Pinning the last tool result must not mean overflowing the window when THAT
  // message is the oversized one (a 200KB fetch/read result is routine). Clamp its
  // content to a bounded excerpt: the synthesis guard only needs the message to
  // exist, and an excerpt is evidence where a dropped message is nothing.
  let clamped = 0;
  if (!fits()) {
    for (const message of history) {
      if (message.role !== "tool") continue;
      if (typeof message.content !== "string" || message.content.length <= MAX_PINNED_TOOL_RESULT_CHARS) continue;
      message.content = message.content.slice(0, MAX_PINNED_TOOL_RESULT_CHARS) + TOOL_RESULT_CLAMP_MARKER;
      clamped++;
      if (fits()) break;
    }
  }
  return { dropped, clamped, digested, digestedStaleChars, digestTrigger, deferredStaleChars };
}

/** Index at which the fresh window starts: the FRESH_TOOL_TURNS-th tool-calling
 *  assistant message counted from the end. Everything at or after it is what the agent
 *  is currently working from and is never rewritten. 0 when the run has not made that
 *  many tool-calling turns yet — nothing is stale, and the caller's loop then covers
 *  nothing. Structural (message roles only), so it holds for any agent and any task. */
/**
 * Where a sub-agent iteration's nudges go.
 *
 * The head is the KV-cache key: the provider folds the leading system run into one message and
 * the chat template renders the tool block next to it (behind it on the template this was measured
 * on; AHEAD of it on the deployed Qwen3.6 template — see turn-system-prompt.ts), so a single
 * character appended to the system prompt re-prefills the whole accumulated history, and on the
 * first template the tool block with it. Measured on a
 * 24,731-token sub-agent context: unchanged head 0.33 s; the same request with the budget-warning
 * text appended to the system message 41.29 s; that identical text moved to a trailing message
 * 0.87 s. Three of the loop's six nudges are one-shot latches, so each of them broke the prefix
 * twice — once when it appeared and once when it was gone.
 *
 * Delivered after the history, a non-leading system message is relabelled as context in position
 * by the provider and read as the most recent instruction, which is exactly what a per-iteration
 * nudge is. The same rule the orchestrator got in 2066738, one level down.
 */
export function composeSubAgentMessages(
  systemPrompt: string,
  history: readonly LLMMessage[],
  nudges: readonly string[],
): LLMMessage[] {
  const trailing = nudges.filter((n) => n.trim().length > 0).join("\n\n");
  return [
    { role: "system", content: systemPrompt },
    ...history,
    ...(trailing ? [{ role: "system" as const, content: trailing }] : []),
  ];
}

export function freshWindowStart(history: readonly LLMMessage[], freshTurns = FRESH_TOOL_TURNS): number {
  let turns = 0;
  for (let i = history.length - 1; i >= 1; i--) {
    const message = history[i];
    if (message?.role !== "assistant" || (message.tool_calls?.length ?? 0) === 0) continue;
    turns++;
    if (turns >= freshTurns) return i;
  }
  return 0;
}

/** Everything the digest WOULD shrink, computed without touching the history. The
 *  per-candidate digests are pure and idempotent, so the dry run is the same string
 *  work the pass itself does — `pendingStaleChars` is exactly what `apply()` removes. */
interface StaleDigestPlan {
  /** Σ over stale candidates of (current length − digested length). */
  pendingStaleChars: number;
  /** Rewrites every candidate in one pass. Returns the messages it changed. */
  apply(): LLMMessage[];
}

/** What the agent has already acted on, and what each piece digests to. A web page's result
 *  keeps its text up to `pageTextChars` (STALE_PAGE_TEXT_CHARS; a file read's bound when the
 *  request overflows). */
function planStaleDigest(
  history: LLMMessage[],
  pageTextTool: PageTextTool,
  pageTextChars: number,
  freshTurns = FRESH_TOOL_TURNS,
): StaleDigestPlan {
  const boundary = freshWindowStart(history, freshTurns);
  const edits: Array<{ message: LLMMessage; content: string | null; args: Array<{ index: number; digest: string }> }> = [];
  let pendingStaleChars = 0;
  // A tool message names its call, the call names the tool.
  const toolByCallId = new Map<string, string>();
  for (let i = 1; i < boundary; i++) {
    for (const call of history[i]?.tool_calls ?? []) toolByCallId.set(call.id, call.function.name);
  }
  // From 1: index 0 is the task statement, pinned here for the same reason the drop
  // loop pins it — it is the only statement of what the run is FOR.
  for (let i = 1; i < boundary; i++) {
    const message = history[i];
    if (!message) continue;
    let content: string | null = null;
    const args: Array<{ index: number; digest: string }> = [];

    if (message.role === "tool" && typeof message.content === "string"
      && !DELEGATION_RESULT_PREFIX_RE.test(message.content)) {
      const tool = message.tool_call_id !== undefined ? toolByCallId.get(message.tool_call_id) : undefined;
      content = tool !== undefined && pageTextTool(tool)
        ? digestStalePageResult(message.content, pageTextChars)
        : digestStaleToolResult(message.content);
      if (content !== null) pendingStaleChars += message.content.length - content.length;
    }

    (message.tool_calls ?? []).forEach((call, index) => {
      const digest = digestStaleToolCallArguments(call.function.arguments);
      if (digest === null) return;
      pendingStaleChars += call.function.arguments.length - digest.length;
      args.push({ index, digest });
    });

    if (content !== null || args.length > 0) edits.push({ message, content, args });
  }

  return {
    pendingStaleChars,
    apply: () => {
      for (const edit of edits) {
        if (edit.content !== null) edit.message.content = edit.content;
        for (const { index, digest } of edit.args) edit.message.tool_calls![index]!.function.arguments = digest;
      }
      return edits.map((edit) => edit.message);
    },
  };
}

/** Head+tail excerpt of an over-sized stale tool result, or null to leave it alone.
 *  The marker names the original size and points at the recovery path: the bytes are
 *  still on disk / still fetchable, and re-reading a window of them costs one tool call
 *  against the ~8_600 tokens per iteration the verbatim copy was costing. */
function digestStaleToolResult(content: string): string | null {
  if (content.length <= MAX_STALE_TOOL_RESULT_CHARS) return null;
  const head = content.slice(0, STALE_RESULT_HEAD_CHARS);
  const tail = content.slice(content.length - STALE_RESULT_TAIL_CHARS);
  const digest = `${head}\n… [${content.length - head.length - tail.length} chars elided — `
    + `stale tool result, already acted on. Re-read the source (read_file offset/limit) `
    + `if you still need the middle.]\n${tail}`;
  return digest.length < content.length ? digest : null;
}

/** A stale web page's result as its text (readableBrowserAnswer; any other page comes back as
 *  it is), whole up to `maxChars`, else its start and end within that bound. Null to leave it
 *  alone. Idempotent by the bound: a page's text is a fixed point of readableBrowserAnswer, and
 *  a digest is never longer than `maxChars`. */
function digestStalePageResult(content: string, maxChars: number): string | null {
  const text = readableBrowserAnswer(content);
  let digest = text;
  if (text.length > maxChars) {
    const [headChars, tailChars] = maxChars >= STALE_PAGE_TEXT_CHARS
      ? [STALE_PAGE_HEAD_CHARS, STALE_PAGE_TAIL_CHARS]
      : [STALE_RESULT_HEAD_CHARS, STALE_RESULT_TAIL_CHARS];
    const head = text.slice(0, headChars);
    const tail = text.slice(text.length - tailChars);
    digest = `${head}\n… [${text.length - head.length - tail.length} chars of this page elided — `
      + `an older page, kept as its start and end.]\n${tail}`;
  }
  return digest.length < content.length ? digest : null;
}

/** Same for a stale tool_call argument payload, keyed on the JSON string VALUES so the
 *  call stays parseable — a chat template that parses `arguments` must not be handed a
 *  stub. Anything we cannot parse, or cannot make smaller, is left exactly as it was. */
function digestStaleToolCallArguments(argumentsJson: string): string | null {
  if (argumentsJson.length <= STALE_ARG_VALUE_MIN_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const digestedArgs: Record<string, unknown> = {};
  let changed = false;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string" && value.length > STALE_ARG_VALUE_MIN_CHARS) {
      digestedArgs[key] = `${value.slice(0, STALE_ARG_VALUE_KEEP_CHARS)}`
        + `\n… [${value.length - STALE_ARG_VALUE_KEEP_CHARS} chars elided — already written to disk; read_file to see it]`;
      changed = true;
    } else {
      digestedArgs[key] = value;
    }
  }
  if (!changed) return null;
  const digest = JSON.stringify(digestedArgs);
  return digest.length < argumentsJson.length ? digest : null;
}

/** How many messages the drop at `index` covers: the message itself plus the tool
 *  results that answer its tool_calls. Splitting that pair produces a request strict
 *  chat templates reject. 0 when there is nothing at `index`. */
function dropSpan(history: readonly LLMMessage[], index: number): number {
  const victim = history[index];
  if (!victim) return 0;
  const answeredIds = new Set((victim.tool_calls ?? []).map((c) => c.id));
  let span = 1;
  while (answeredIds.size > 0) {
    const next = history[index + span];
    if (!next || next.role !== "tool") break;
    if (next.tool_call_id !== undefined && !answeredIds.has(next.tool_call_id)) break;
    span++;
  }
  return span;
}

/** Would dropping `span` messages at `index` still leave at least one tool result? */
function dropKeepsAToolResult(history: readonly LLMMessage[], index: number, span: number): boolean {
  // A block that holds no tool result can never remove the last one.
  if (!history.slice(index, index + span).some((m) => m.role === "tool")) return true;
  return history.some((m, i) => m.role === "tool" && (i < index || i >= index + span));
}
