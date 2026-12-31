/**
 * Orchestrator prompt-cache warm-keeper (agents.performance.promptCacheWarmKeeper).
 *
 * Every orchestrator turn begins with the same ~16k tokens, the tool block and the base prompt.
 * A turn that finds them in the model server's cache (cache_prompt=true, see lmstudio.ts) reads
 * only what follows; the first turn of a conversation that does not find them waits 16-20 s for
 * its first word. So they are read ahead of it, by a minimal completion in the background.
 *
 * A WARM-UP IS WORTH NOTHING UNLESS IT IS THE TURN'S OWN PROMPT, the thinking level included.
 * Qwen4's chat template opens the prompt with "Reasoning effort is set to high.", as gpt-oss does
 * with its `Reasoning:` line, so the warm-ups, sent with thinking off, warmed each other and never
 * a turn: from 24 to 30 December 2026, 55 of them went out and 11 of 19 first turns were cold
 * (17-18k tokens read again). They carry the turn's level now, and stop after one token. The base
 * prompt is the person's, too: it holds the name and the tone they gave their assistant.
 *
 * WHEN. As the gateway starts; when a page with a stage opens for the first time (markStageOpen);
 * and once promptCacheWarmIdleMs has passed since the last turn. Not right after it: the server
 * gives a new prompt the most similar state it holds and drops what follows the shared part, and
 * right after a turn that is the conversation the person is still in. Up to twice as long as the
 * head, its next turn would read all of it behind the head again.
 *
 * The warm-up is ABORTED the instant a real turn starts, so it never queues ahead of the user. An
 * abort is not free, though, and it saves nothing: live probe E5 (2026-09-26) found the server
 * DROPS an aborted prompt (a resend reused 0% of it) and the next head call ran 952 ms
 * slower than after a completed call (410 ms). So a warm-up that collides with a turn
 * costs that turn about a second, and every extra head queued here widens the window in
 * which it can. Flag-gated (default off) so first-token latency can be A/B'd.
 * Concurrency-safe: warms only when ALL orchestrator turns are idle (an active-turn
 * counter), so it never contends with a live turn.
 *
 * Which heads: the one every non-forced turn sends (lean base + the full tool block); behind
 * agents.performance.promptCacheWarmForcedHeads, the heads a FORCED orchestration iteration
 * sends; and both once more with the stage's tool, once a stage is in use (see collectWarmHeads).
 * They go out as a queue, most valuable first, that re-checks between heads that no turn has
 * started since the queue began.
 */
import { getConfig } from "../config/loader.js";
import { applyActiveModelPreset, getChatProvider, getChatProviderWithOverride } from "../providers/index.js";
import type { ChatProvider, CompletionCallOptions, LLMMessage, LLMToolDef } from "../providers/lmstudio.js";
import { defaultSystemPrompt, splitOrchestrationModule } from "./session.js";
import { getToolsAsLLMDefs } from "../tools/registry.js";
import { getMainAssistantToolNames } from "./default-tools.js";
import { filterForcedOrchestrationTools } from "./forced-orchestration-tools.js";
import { STAGE_TOOL, stageToolFirst } from "./stage.js";
import type { Identity } from "../runtime/accounts.js";
import { resolveEffortProfile } from "../runtime/effort-context.js";
import { runWithCallAttribution, runWithRequestContext, type RequestCallSite } from "../runtime/request-context.js";
import { childLogger } from "../logger.js";

const log = childLogger("agent:cache-warmer");

/**
 * The label the warm-up's provider_model_call rows carry. Unlabelled, they were a large
 * prompt with no session and no call site, which an analysis of the audit log could not tell
 * apart from an orchestrator call that lost its context, and their GPU time (about 15 s cold at
 * boot) could not be charged to anything.
 */
const CACHE_WARM_ATTRIBUTION = {
  callSite: "cache_warm" as RequestCallSite,
  agentName: "cache_warmer",
  // The re-warm timer fires in whatever context markOrchestratorIdle ran in. The warm-up is
  // between turns and belongs to none of them, so it must not carry a session it inherited.
  sessionId: undefined,
};

let rewarmTimer: ReturnType<typeof setTimeout> | null = null;
let warmAbort: AbortController | null = null;
let running = false;
let activeTurns = 0;
/** Bumped by every turn start, so a queue that began before it stops at its next head even if
 *  that turn has already finished by then (the idle window after it arms a fresh queue). */
let warmGeneration = 0;
let queueRunning = false;
/** A page with a stage has been open since this process started, or a turn came from one. */
let stageInUse = false;
/** Whose prompt is read ahead: whoever wrote last, or opened the first stage. At the start nobody is known. */
let person: Identity | undefined;

function enabled(): boolean {
  return getConfig().agents?.performance?.promptCacheWarmKeeper === true;
}
/** A Claude preset keeps what it has read for minutes only, and is paid for each time. */
function onClaude(): boolean {
  const config = getConfig();
  return applyActiveModelPreset(config.agents.defaults.model, config).primary.startsWith("anthropic/");
}
function idleMs(): number {
  return getConfig().agents?.performance?.promptCacheWarmIdleMs ?? 1_800_000;
}
function forcedHeadsEnabled(): boolean {
  return getConfig().agents?.performance?.promptCacheWarmForcedHeads === true;
}
function toolBlockFrozen(): boolean {
  return (getConfig().orchestration?.stableToolBlock ?? "off") === "freeze";
}

/** One head the warm-keeper prefills: the leading system run as the turn emits it, and a tool block. */
export interface WarmHead {
  /**
   * "full": the head of every turn that is not forced (lean base + the whole tool block).
   * "full_module": lean base + orchestration module + the whole tool block — under
   *   orchestration.stableToolBlock "freeze", what a forced iteration of a module turn sends
   *   until its plan is recorded. The one after that goes out with thinking off
   *   (runtime.ts FORCED_TOOL_CALL_CONTROLS): no warm-up is for it on Qwen4 or gpt-oss.
   * "forced_plan": the first forced iteration of a turn with no plan yet (record_plan offered).
   * "forced_dispatch": a forced iteration once the plan exists (execute_plan offered).
   * "stage", "stage_module": "full" and "full_module" of a turn with a stage beside the answer
   *   (agent/stage.ts), which offers one tool more, the first.
   */
  label: "full" | "full_module" | "forced_plan" | "forced_dispatch" | "stage" | "stage_module";
  /** The system messages in the order turn-system-prompt.ts buildStableHead emits them; the
   *  provider folds them exactly as it folds the turn's, so the warm prefix is a prefix of it. */
  system: LLMMessage[];
  tools: LLMToolDef[];
}

/**
 * The heads to warm, in the order they are worth warming.
 *
 * THE FULL HEAD FIRST: every turn that is not forced sends it, so it is the one a real turn is
 * most likely to meet.
 *
 * THE FORCED HEADS (agents.performance.promptCacheWarmForcedHeads, default off). A turn that must
 * orchestrate before it answers sends a SUBSET of the tool block on its forced iterations, and
 * the subset itself flips once a plan is recorded: record_plan is offered while no plan exists,
 * execute_plan once one does (filterForcedOrchestrationTools). c297c5ea's first two forced calls
 * were both cold for exactly that reason — 12.8 s and 12.7 s to first token, cacheN 0 each — the
 * first because only the full head was warm, the second because the subset had changed under it.
 * Live probe E7 prices a switch to an unwarmed subset at 8.3 s (0% reused), and every switch pays
 * again. c297c5ea was an artifact turn, and artifact turns carry the orchestration module, so each
 * forced head is lean base + module, folded as buildStableHead folds it, with the subset for one
 * plan state — derived through the SAME filter the turn uses. The record_plan head goes first: it
 * is the first forced call of such a turn.
 *
 * Deliberately not warmed: the subset without list_agents (removed on freshness/source/artifact
 * turns unless the user asked for the catalog) and forced heads WITHOUT the module — which is what
 * a plain question the upfront source judge forces sends (it names no artifact and the judge's
 * "yes" builds no intent guidance; cache-warmer-forced-heads.test.ts shows both). Which
 * variants real turns send is what the head hashes on the provider rows count (toolsHash,
 * prompt_section_sizes.baseModuleHash); a variant earns a slot here from those counts, not
 * from a guess. Each extra head costs up to 21 s of GPU when nothing of it is left and 1-3 s when
 * it is, once after every pause, and widens the window in which a user's message meets an
 * in-flight warm-up.
 *
 * UNDER orchestration.stableToolBlock "freeze" THERE ARE NO SUBSET HEADS (2026-10-05). A forced
 * iteration then sends the turn's whole tool block and enforces the subset at the call site
 * (refusals logged as tool_restriction_refused), so its head is the full head, plus the module on
 * a module turn. The forced heads are then "full" itself and "full_module" (lean base + module +
 * the whole tool block); the two subset heads would warm a prefix no call sends. Without a split
 * there is no module, and the full head is the only one.
 *
 * THE STAGE'S HEADS (once a stage is in use). A turn from the page /stage or the figure on the
 * desktop offers show_on_stage as well, and the tools stand before the base prompt: with one tool
 * more it is another prompt, from the first tool on (stageToolFirst). Not before one is in use, or
 * each start would read 16k tokens for a page nobody has. After the chat's heads, so that a server
 * which keeps one prompt only has the one of the page that is open.
 */
export function collectWarmHeads(opts: {
  /** Override the flag: the latency probe (E9) measures these heads before anyone turns it on. */
  forcedHeads?: boolean;
  /** Override orchestration.stableToolBlock: E9 measures the forced SUBSET heads whatever the deployment runs. */
  stableToolBlock?: "off" | "freeze";
} = {}): WarmHead[] {
  const config = getConfig();
  let base = defaultSystemPrompt();
  let orchestrationModule: string | null = null;
  // Warm the SAME lean base the split turn actually sends — otherwise the warmed KV prefix
  // diverges at "## Swarm Rules" from the live lean base and the warm-up buys almost nothing.
  if (config.agents?.performance?.splitOrchestrationPrompt === true) {
    const split = splitOrchestrationModule(base);
    base = split.leanBase;
    orchestrationModule = split.orchestrationModule;
  }
  if (!base) return [];

  // WARM THE SHAPE THE TURN ACTUALLY SENDS, tool block included.
  //
  // This used to pass an empty tool array while every real turn carries the orchestrator's
  // whole tool block — 36 schemas and ~9,170 tokens under `orchestration_only`, 89 and
  // ~19,550 under `hybrid`. The server renders tools into the prompt, so a tool-less
  // warm-up prefills a prefix that diverges from the live one before the tools begin, and
  // the next real turn pays the full cold prefill anyway.
  //
  // Measured against the serving model with this deployment's REAL base prompt and real
  // 36-tool block (15,508 prompt tokens), a unique marker per trial:
  //   old warmer, tool-less warm then a real turn -> 17,394 ms
  //   FIXED warmer, tooled warm then the same turn->     456 ms
  //   no warm-up at all, cold                     -> 16,887 ms
  //
  // The old warmer was WORSE THAN NOTHING: it burned 7.3s of GPU and left the real turn
  // slower than an unwarmed one, because it filled the cache with a prefix no turn shares.
  //
  // So the tool array is not a detail of the warm-up; it is most of what is being warmed.
  // It is derived from the same functions the turn uses, so a change to the tool mode or
  // the lean catalog moves both together instead of silently splitting them apart.
  let tools: ReturnType<typeof getToolsAsLLMDefs> = [];
  let stageTools: typeof tools = [];
  try {
    tools = getToolsAsLLMDefs(getMainAssistantToolNames());
    if (stageInUse) stageTools = stageToolFirst(getToolsAsLLMDefs([...getMainAssistantToolNames(), STAGE_TOOL]));
  } catch {
    // A registry not yet populated at boot: warm what we can rather than not at all.
  }

  const lean: LLMMessage[] = [{ role: "system", content: base }];
  const heads: WarmHead[] = [{ label: "full", system: lean, tools }];
  const stageHeads: WarmHead[] = stageTools.length > tools.length ? [{ label: "stage", system: lean, tools: stageTools }] : [];
  if ((opts.forcedHeads ?? forcedHeadsEnabled()) && tools.length > 0) {
    // Lean base, then the module as its own system message: the order buildStableHead emits
    // them in, so the provider's fold makes this a strict prefix of the forced turn's head
    // (which goes on with the date line). Without a split there is no module to add: the
    // base already holds it.
    const system: LLMMessage[] = [
      ...lean,
      ...(orchestrationModule ? [{ role: "system" as const, content: orchestrationModule }] : []),
    ];
    const frozen = (opts.stableToolBlock ?? (toolBlockFrozen() ? "freeze" : "off")) === "freeze";
    if (frozen) {
      // The forced call sends the full block: its head is "full" (already queued) or, on a module
      // turn, this one. Same tool array as "full", so the two differ only after the lean base.
      if (orchestrationModule) {
        heads.push({ label: "full_module", system, tools });
        if (stageHeads.length > 0) stageHeads.push({ label: "stage_module", system, tools: stageTools });
      }
    } else {
      // The stage's tool is in neither subset: a forced call from a stage sends the chat's.
      heads.push(
        { label: "forced_plan", system, tools: filterForcedOrchestrationTools(tools, { planRecorded: false }) },
        { label: "forced_dispatch", system, tools: filterForcedOrchestrationTools(tools, { planRecorded: true }) },
      );
    }
  }
  return [...heads, ...stageHeads];
}

/**
 * The options a warm-up is sent with, the orchestrator's and a specialist's
 * (agent/sub-agent-head-rewarm.ts): ONE output token, and nothing about thinking.
 *
 * The prefill is the whole point, and the warm-ups used to decode 59-68 thinking tokens after it
 * for nobody. Thinking stays as the provider has it, which is how the calls it is for go out: where
 * the level is part of the head (gpt-oss, Qwen4) any other warms a prompt that next to no call sends,
 * and where it is not, it costs nothing behind a ceiling of one token.
 */
export const WARM_CALL_OPTIONS: Readonly<CompletionCallOptions> = Object.freeze({ maxTokens: 1 });

/** Prefill one head. False when the warm-up was aborted: a turn has taken the model. */
async function warmHead(provider: ChatProvider, head: WarmHead): Promise<boolean> {
  const ac = new AbortController();
  warmAbort = ac;
  const t0 = Date.now();
  try {
    // The prefill of the head is the entire point; the one token generated off a "." user
    // message is irrelevant to the cached prefix.
    await runWithCallAttribution(CACHE_WARM_ATTRIBUTION, () =>
      provider.complete([...head.system, { role: "user", content: "." }], head.tools, ac.signal, WARM_CALL_OPTIONS));
    if (!ac.signal.aborted) {
      log.debug(
        { head: head.label, ms: Date.now() - t0, systemChars: head.system.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0), toolCount: head.tools.length },
        "orchestrator prompt prefix warmed",
      );
    }
  } catch {
    // aborted (a real turn took over) or a transient provider error — best-effort.
  } finally {
    if (warmAbort === ac) warmAbort = null;
  }
  return !ac.signal.aborted;
}

/**
 * Warm the heads one after another, most valuable first, for as long as nothing else wants the
 * model. Between two heads it re-checks that no turn has started since the queue began (the
 * generation) and none is running: a turn that started aborts the in-flight head
 * (markOrchestratorActivity) and the queue does not send the next one — E5's abort cost is paid
 * at most once per collision, never once per queued head. The heads are asked for anew each time:
 * those of a stage that opens meanwhile join the queue.
 */
async function warmQueue({ stageOnly = false } = {}): Promise<void> {
  if (!running || !enabled() || queueRunning || warmAbort || activeTurns > 0) return;
  const generation = warmGeneration;
  const done = new Set<WarmHead["label"]>();
  queueRunning = true;
  try {
    if (onClaude()) return;
    // As a turn without an effort of its own is sent (agent/runtime.ts).
    const { enableThinking, reasoningEffort } = resolveEffortProfile();
    const provider = enableThinking === undefined && reasoningEffort === undefined
      ? getChatProvider()
      : getChatProviderWithOverride({
        ...(enableThinking !== undefined ? { enableThinking } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      });
    for (;;) {
      // Only what they read is the person's: the call itself is nobody's (CACHE_WARM_ATTRIBUTION).
      const head = runWithRequestContext(person ? { identity: person } : {}, () => collectWarmHeads())
        .find(({ label }) => !done.has(label) && (!stageOnly || label.startsWith("stage")));
      if (!head || !(await warmHead(provider, head))) return;
      if (!running || generation !== warmGeneration || activeTurns > 0) return;
      done.add(head.label);
    }
  } catch {
    // No provider, or no prompt to build a head from: best-effort.
  } finally {
    queueRunning = false;
  }
}

/** A real orchestrator turn is starting — free the model: cancel any pending re-warm
 *  and abort any in-flight warm so it never queues ahead of the user's turn. */
export function markOrchestratorActivity({ stage = false }: { stage?: boolean } = {}): void {
  activeTurns += 1;
  warmGeneration += 1;
  // It leaves its own head behind; from here on the re-warm includes it.
  stageInUse ||= stage;
  if (rewarmTimer) {
    clearTimeout(rewarmTimer);
    rewarmTimer = null;
  }
  if (warmAbort) {
    warmAbort.abort();
    warmAbort = null;
  }
}

/**
 * A page with a stage is open (the RPC method stage.open): the page /stage or the figure on the
 * desktop. The first one gets its heads warmed there and then, each later one with the rest.
 */
export function markStageOpen(identity?: Identity): void {
  if (stageInUse) return;
  stageInUse = true;
  person = identity ?? person;
  void warmQueue({ stageOnly: true });
}

/** An orchestrator turn finished — once ALL turns are idle, schedule a re-warm
 *  after the idle window so the next user turn reuses the (possibly evicted) prefix. The next
 *  turn is its person's, most likely; a job or a scene (`synthetic`) that ran meanwhile has none. */
export function markOrchestratorIdle(identity?: Identity): void {
  if (activeTurns > 0) activeTurns -= 1;
  if (identity && identity.principal !== "synthetic") person = identity;
  if (!enabled() || !running || activeTurns > 0) return;
  if (rewarmTimer) clearTimeout(rewarmTimer);
  rewarmTimer = setTimeout(() => {
    rewarmTimer = null;
    void warmQueue();
  }, idleMs());
  if (typeof rewarmTimer.unref === "function") rewarmTimer.unref();
}

/**
 * How many turns this process is running. runTurn brackets every turn, nested ones included, with
 * the two calls above whether or not the warm-keeper is on, so other background work that must not
 * compete with a turn reads the count here (the sandbox canary, observability/health-checks.ts).
 */
export function orchestratorTurnsRunning(): number {
  return activeTurns;
}

export function startCacheWarmer(): void {
  if (running || !enabled()) return;
  running = true;
  // Boot warm-up so the very first turn after startup reuses the prefix.
  void warmQueue();
  log.info({ idleMs: idleMs() }, "Prompt-cache warm-keeper started");
}

export function stopCacheWarmer(): void {
  running = false;
  warmGeneration += 1;
  if (rewarmTimer) {
    clearTimeout(rewarmTimer);
    rewarmTimer = null;
  }
  if (warmAbort) {
    warmAbort.abort();
    warmAbort = null;
  }
}
