/**
 * record_plan — the orchestrator's first-class plan checkpoint.
 *
 * On a complex/multi-agent turn the orchestrator records a short structured plan
 * before fanning out. The plan is persisted in a reserved per-session slot (so
 * sub-agents and the risk-gated QA pass can read the same acceptance criteria),
 * and surfaces in the operator dock when a high-stakes/wide plan needs approval.
 * Recording a plan is soft and cheap — trivial turns skip it and answer directly.
 */
import { registerTool, executeTool, type ToolContext, type ToolResult } from "./registry.js";
import { logAudit } from "../audit/logger.js";
import { childLogger } from "../logger.js";
import { getConfig } from "../config/loader.js";
import { currentEffortTier } from "../runtime/effort-context.js";
import { normalizeTurnPlan, loadTurnPlan, persistTurnPlan, countParallelWidth, renderTurnPlan, type TurnPlan } from "../agent/turn-plan.js";
import { progressStepOf } from "../agent/turn-progress.js";
import { planHasDispatchableStep, revisePlanInTurn, stepToolReachable, type PlanRevision } from "./plan-executor.js";
import { orchestratorTurnChangeState } from "../agent/turn-change-request.js";
import { getPerTurnToolCallLimit } from "../agent/delegation-response-collapse.js";
import { turnSteeringManager } from "../agent/turn-steering.js";
import { namedFiles } from "../agent/steering-checkpoint.js";
import { whilePersonDecides } from "../agent/user-input-broker.js";
import { deliverableParameterSchema } from "./delegation-artifact-classification.js";

const log = childLogger("tool:record_plan");

/** D4: a large, high-risk, multi-delegate plan cannot finish inside the LOW-effort budget (~2 min) —
 * the fan-out gets cancelled and the turn back-fills a degraded, unverified answer (run e3cf6c22).
 * Pure/exported: fires only when the effort tier is "low", the plan is high-risk, and it has ≥3
 * delegate steps. Structural (effort tier + riskTier + delegate-step count), no topic/keyword matching. */
export function shouldWarnLowEffortBigPlan(
  effortTier: string | undefined,
  riskTier: string,
  delegateStepCount: number,
): boolean {
  return effortTier === "low" && riskTier === "high" && delegateStepCount >= 3;
}

registerTool({
  name: "record_plan",
  description:
    "Record a short structured plan for a complex, multi-step, or multi-agent turn BEFORE you fan out. " +
    "Skip it for anything you can answer directly or hand to a single specialist. " +
    "A good plan names the objective, the few steps (each tagged reuse | delegate | direct, with the agent for delegate steps and a parallelGroup for independent steps), " +
    "the acceptance criteria the final answer must meet, and the stop conditions. " +
    "Prefer a 'reuse' step (run an existing scene/job/workflow) over decomposing into agents when one fits.",
  parameters: {
    type: "object",
    properties: {
      objective: { type: "string", description: "One sentence: what a complete answer for this turn must deliver." },
      steps: {
        type: "array",
        description: "Ordered plan steps (keep it short — a handful, not a project plan).",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Short id, e.g. 's1' (referenced by dependsOn)." },
            description: { type: "string", description: "One line describing the step." },
            kind: { type: "string", enum: ["reuse", "delegate", "direct"], description: "reuse = run an existing scene/job/workflow; delegate = hand to an agent; direct = a tool call or your own work." },
            agent: { type: "string", description: "Target agent name for a delegate step." },
            workflow: { type: "string", description: "Scene or job name for a reuse step — set this and execute_plan can run the step for you; without it the step is yours to run." },
            tool: { type: "string", description: "Tool name for a direct step — set this (with toolArgs) and execute_plan runs the tool as part of the plan, in its dependency order. Leave unset for a direct step that is your own reasoning; the step is then handed back to you." },
            toolArgs: { type: "object", description: "Arguments for `tool`. Literal values only — a tool takes structured arguments, so it cannot receive an earlier step's output; make a step that needs one a delegate step." },
            parallelGroup: { type: "number", description: "Steps sharing a parallelGroup are independent and may run concurrently." },
            dependsOn: { type: "array", items: { type: "string" }, description: "Ids of steps that must finish first." },
            deliverable: deliverableParameterSchema("delegate_step"),
          },
          required: ["description", "kind"],
        },
      },
      acceptanceCriteria: { type: "array", items: { type: "string" }, description: "What the final answer must satisfy to be acceptable." },
      stopConditions: { type: "array", items: { type: "string" }, description: "When to stop / escalate (e.g. evidence not found, budget exhausted)." },
      riskTier: { type: "string", enum: ["low", "high"], description: "high if the plan touches external actions, spend, credentials, or makes sourced factual claims." },
    },
    required: ["objective", "steps"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const plan = normalizeTurnPlan(args);
    // A PLAN WITH NO STEPS IS NOT A PLAN. The old check only refused one that was ALSO missing its
    // objective, so `{objective: "typo guard", steps: []}` — an actual local-model emission, seen in
    // a live run — recorded successfully, logged "Turn plan recorded", and answered "Now execute it",
    // with nothing to execute. Downstream it is worse than useless: it persists over whatever the
    // turn had, hands riskGatedQA zero acceptance criteria, and gives decidePlanContinuation a plan
    // whose every count is zero. Refusing it turns a silent no-op into a correction the model can act
    // on, which is the whole value of the checkpoint.
    if (plan.steps.length === 0) {
      return {
        success: false,
        output: "",
        error: "A plan needs at least one step. Each step is an object with a `description` (what will be done) and a `kind`: "
          + "\"delegate\" to hand it to a specialist, \"reuse\" to run an existing workflow (name it in `workflow`), or "
          + "\"direct\" for a tool call you make yourself (name it in `tool`). Re-record with the steps you intend to run — "
          + "or, if this turn needs no plan, skip record_plan and just answer.",
      };
    }
    // A DIRECT STEP NAMES A TOOL THE CALLER HAS. execute_plan refuses one that names any other
    // (stepToolReachable), but by then the step has failed, and a plan with a failed step is a failed
    // delegation to the turn: the warden stops a turn after two. In the E2E run of 2026-10-22 an
    // orchestrator planned read_file and edit_file as direct steps, which an orchestration-only turn
    // does not offer; the folded run refused both, the one delegation after it failed too, and the
    // turn was stopped with nothing tried twice. Refused here, the plan is a correction instead.
    const unreachable = plan.steps.filter((step) => step.kind === "direct" && step.tool && !stepToolReachable(step.tool, ctx));
    if (unreachable.length > 0) {
      return {
        success: false,
        output: "",
        error: `Step${unreachable.length === 1 ? "" : "s"} ${unreachable.map((step) => `${step.id} (${step.tool})`).join(", ")} `
          + `name${unreachable.length === 1 ? "s a tool" : " tools"} you cannot call in this turn. Make ${unreachable.length === 1 ? "it a" : "each a"} `
          + "\"delegate\" step for the specialist that can (leave `agent` unset to have it routed), or drop it, and re-record the plan.",
      };
    }
    // A PLAN THAT CANNOT MAKE THE CHANGE ASKED FOR. Every step is the orchestrator's own reasoning
    // (no tool, agent or workflow), the turn asked for a file to be created or changed, and none has
    // been produced, nor anything done on another machine, which leaves no file here: nothing this
    // plan runs can make it, and execute_plan takes the orchestrator's word that such a step is done. In the E2E run of 2026-10-22 an orchestration-only turn
    // planned "read the file" and "replace the heading" as its own steps, declared both done
    // without a call, was held to the final answer, and its delegation after that was refused.
    const change = orchestratorTurnChangeState(ctx.sessionId);
    if (change?.wantsChange && !change.produced && !change.workedElsewhere && plan.steps.every((step) => step.kind === "direct" && !step.tool)) {
      return {
        success: false,
        output: "",
        error: "This turn asks for a file to be created or changed, and no step of this plan can do that: each is your own reasoning, with no tool, agent or workflow. "
          + "Make the step that reads or changes the file a \"delegate\" step for the specialist that can (leave `agent` unset to have it routed), and re-record the plan.",
      };
    }
    // A plan this turn already ran keeps the outcomes of the steps the new one leaves as they were
    // (revisePlanInTurn): revised after the user's message, it no longer redoes its finished work,
    // and the steps a paused execute_plan left running go on. Posted to the person
    // (agent/turn-progress.ts); "changed" when this turn had one.
    const earlier = await loadTurnPlan(ctx.sessionId);
    const { plan: stored, revision } = revisePlanInTurn(earlier, plan, ctx);
    await persistTurnPlan(ctx.sessionId, stored);
    const revisionNote = revision ? planRevisionNote(revision) : "";
    if (ctx.reportProgress) {
      const recordedAt = earlier ? Date.parse(earlier.createdAt) : Number.NaN;
      const revised = ctx.turnStartedAt !== undefined && Number.isFinite(recordedAt) && recordedAt >= ctx.turnStartedAt;
      ctx.reportProgress({ kind: "plan", revised, steps: plan.steps.map(progressStepOf) });
    }
    const width = countParallelWidth(plan.steps);
    logAudit("flow_plan_recorded", {
      agentName: ctx.currentAgentName ?? "main",
      stepCount: plan.steps.length,
      reuseSteps: plan.steps.filter((s) => s.kind === "reuse").length,
      delegateSteps: plan.steps.filter((s) => s.kind === "delegate").length,
      acceptanceCriteria: plan.acceptanceCriteria.length,
      riskTier: plan.riskTier,
      wide: plan.wide,
      parallelWidth: width,
    }, { sessionId: ctx.sessionId, severity: "info" });
    log.info({ steps: plan.steps.length, riskTier: plan.riskTier, wide: plan.wide }, "Turn plan recorded");

    // High-stakes / wide plan-approval pause (Phase 3c). Off by default; when on,
    // a high-risk or wide plan must be approved in the operator dock BEFORE the
    // orchestrator fans out. Degrades safely: a timeout or a missing channel
    // returns control without dead-ending or auto-executing the risky plan.
    const approvalResult = await maybeRequestPlanApproval(plan, ctx, width);
    if (approvalResult) return approvalResult;

    const delegateStepCount = plan.steps.filter((s) => s.kind === "delegate").length;
    const reuseStepCount = plan.steps.filter((s) => s.kind === "reuse").length;
    // Counter the "I planned, so I'm done" off-ramp: recording a plan is NOT
    // execution. Nudge the EXACT execution tool per step kind — reuse steps run via
    // run_workflow, delegate steps via the delegation tools — so a planned reuse step
    // actually fires the scene/job instead of being silently dropped.
    const execParts: string[] = [];
    if (reuseStepCount > 0) {
      execParts.push(`run the ${reuseStepCount} reuse step${reuseStepCount === 1 ? "" : "s"} via run_workflow (the planned scene/job)`);
    }
    if (delegateStepCount > 0) {
      execParts.push(`run the ${delegateStepCount} delegate step${delegateStepCount === 1 ? "" : "s"} — parallel_delegate for genuinely independent work, delegate_to_agent or run_task_graph otherwise`);
    }
    // D4 (session e3cf6c22): a large, high-risk, multi-delegate plan cannot finish inside the
    // LOW-effort budget (~2 min) — the fan-out gets cancelled and the turn back-fills a degraded,
    // unverified answer. Warn the orchestrator UP FRONT so it sets expectations with the user instead
    // of silently attempting a doomed run. Structural (delegate-step count + riskTier + effort tier);
    // no topic/keyword matching. Advisory only — it never blocks the plan.
    // A reuse step whose workflow is named only in prose is not dispatchable — execute_plan can
    // only hand it back. Cheaper to say so now, while the plan is still being written, than to
    // discover it as a step that quietly became the orchestrator's own work.
    const unnamedReuse = plan.steps.filter((s) => s.kind === "reuse" && !s.workflow).map((s) => s.id);
    const unnamedReuseNote = unnamedReuse.length > 0
      ? ` NOTE: reuse step${unnamedReuse.length === 1 ? "" : "s"} ${unnamedReuse.join(", ")} name${unnamedReuse.length === 1 ? "s" : ""} no workflow, so execute_plan cannot run ${unnamedReuse.length === 1 ? "it" : "them"} — re-record with \`workflow\` set to the scene/job name, or run ${unnamedReuse.length === 1 ? "it" : "them"} yourself.`
      : "";
    const budgetWarning = shouldWarnLowEffortBigPlan(currentEffortTier(), plan.riskTier, delegateStepCount)
      ? ` ⚠️ BUDGET NOTE: ${delegateStepCount} delegate steps at HIGH risk under LOW effort (~2 min budget) — this will very likely NOT finish in time. Prefer telling the user to re-run at a higher effort tier (medium/high) or with a longer --timeout; if you proceed anyway, keep the scope tight and make any partial result's limitations explicit in your final answer.`
      : "";
    // THE PLAN ROUND FOLD (orchestration.planRoundFold). Past the approval pause above, so a plan
    // that needed approval only runs once it has it. Not under the budget note: that note asks the
    // orchestrator to decide whether to run the plan at all, and folding would decide for it.
    const folded = budgetWarning ? null : await foldPlanExecution(stored, ctx);
    // A refused or malformed run (a dependsOn cycle, a scene that gates execute_plan behind an
    // approval the operator denied) dispatched nothing: the plan stands as recorded, and the model
    // is told why it did not run rather than simply to run it.
    const foldFailedNote = folded && !folded.success
      ? ` NOTE: running this plan in the same call did not start — ${(folded.error ?? "execute_plan failed").slice(0, 300)}`
      : "";
    if (folded?.success) {
      // The run paused for the user's message: its report says what runs and how to carry on, and
      // the receipt's "every step has run" would be false.
      const paused = folded.metadata?.["steeringCheckpoint"] === true;
      return {
        success: true,
        output: `Plan recorded (${plan.steps.length} step${plan.steps.length === 1 ? "" : "s"}, risk: ${plan.riskTier}) and `
          + (paused ? "STARTED in this same call. " : `EXECUTED in this same call — ${foldReceipt(folded.metadata)}`)
          + revisionNote
          + unnamedReuseNote
          + `\n\n${folded.output}`,
        metadata: {
          stepCount: plan.steps.length,
          riskTier: plan.riskTier,
          wide: plan.wide,
          ...folded.metadata,
          planRoundFold: true,
          // The folded run is an execute_plan call the turn did not see, so it is reported with the
          // steps it dispatched: the turn's per-turn count of execute_plan then matches what ran.
          nestedCalls: [
            { tool: "execute_plan", success: true },
            ...(Array.isArray(folded.metadata?.["nestedCalls"]) ? folded.metadata["nestedCalls"] as unknown[] : []),
          ],
        },
      };
    }
    return {
      success: true,
      output: `Plan recorded (${plan.steps.length} step${plan.steps.length === 1 ? "" : "s"}, risk: ${plan.riskTier}). `
        + (execParts.length > 0
          ? `Recording a plan is NOT execution. CALL execute_plan to run this plan in its own dependency order — it dispatches each step by kind (delegate to the specialist, reuse to the named workflow), runs a parallelGroup concurrently, feeds each step's result to the steps that depend on it, and hands \`direct\` steps back to you. `
            + `Or drive it yourself and ${execParts.join(", and ")}. Either way: do NOT write the final answer until those steps have actually run; a tool-free answer after only record_plan does not satisfy this plan.`
          : `Now execute it and make sure the final answer meets the acceptance criteria.`)
        + revisionNote + unnamedReuseNote + budgetWarning + foldFailedNote,
      metadata: { stepCount: plan.steps.length, riskTier: plan.riskTier, wide: plan.wide, ...(budgetWarning ? { budgetWarning: true } : {}) },
    };
  },
});

const OWED_LABEL: Record<string, string> = { failed: "failed", manual: "yours to do", pending: "not run yet" };

/** What a revised plan kept of the one it replaced, and what it cancelled or discarded (revisePlanInTurn). */
function planRevisionNote(revision: PlanRevision): string {
  const parts = [
    revision.kept.length > 0 ? `kept with their results: ${revision.kept.join(", ")}` : "",
    revision.stillRunning.length > 0 ? `still running, collected by execute_plan: ${revision.stillRunning.join(", ")}` : "",
    revision.cancelled.length > 0 ? `cancelled while running, as you changed or removed them: ${revision.cancelled.join(", ")}` : "",
    revision.discarded.length > 0 ? `results discarded, as you changed them or what they build on: ${revision.discarded.join(", ")}` : "",
    // Discarded is the result, not the files: a cancelled step that had saved its text was reported
    // to the user as "not written" (steering lab 2026-12-10).
    revision.leftFiles?.length
      ? `the files they wrote stay in the workspace — ${revision.leftFiles.map(({ id, files }) => `${id}: ${namedFiles(files)}`).join("; ")}`
      : "",
  ].filter(Boolean);
  return parts.length > 0 ? ` From the plan this replaces — ${parts.join("; ")}.` : "";
}

/**
 * The folded receipt's verdict, naming every step still owed by id. It leads the tool result, and
 * the collapsed history keeps a plan report's head: a model told only "do not call execute_plan
 * unless the report says so" could not see the part of the report that said so.
 */
function foldReceipt(metadata: Record<string, unknown> | undefined): string {
  const owed = (Array.isArray(metadata?.["outstandingSteps"]) ? metadata["outstandingSteps"] as unknown[] : [])
    .flatMap((entry) => {
      const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
      return typeof record["id"] === "string" ? [{ id: record["id"], status: String(record["status"] ?? "") }] : [];
    });
  if (owed.length === 0) {
    return "every step has run, so do NOT call execute_plan again: write the answer from the results below.";
  }
  return `still outstanding: ${owed.map((o) => `${o.id} (${OWED_LABEL[o.status] ?? o.status})`).join(", ")}. `
    + "Deal with those as the report below says — execute_plan({retry:[…]}) for a failed step, execute_plan({completed:[…]}) once you have done yours — "
    + "and do NOT call execute_plan for the steps that are done.";
}

/**
 * Run the plan just recorded through execute_plan, inside this call — or null when the fold does
 * not apply (orchestration.planRoundFold).
 *
 * THE ROUND IT REMOVES. record_plan used to end with "CALL execute_plan", so every planned turn
 * spent a whole orchestrator round on a call that takes no arguments: 1-2 s warm, 8-13 s on a cold
 * head, more with thinking on (finding 2026-10-05; eval/latency/README.md, lever plan_round_fold).
 * The executor goes through the registry exactly as the model's own call would, so the tier gate,
 * a scene's approval step and the per-turn budget apply to it unchanged, and its steps are reported
 * back to the turn by the caller (nestedCalls).
 */
async function foldPlanExecution(plan: TurnPlan, ctx: ToolContext): Promise<ToolResult | null> {
  if (!(getConfig().orchestration?.planRoundFold ?? true)) return null;
  // Only when record_plan was the response's ONLY call — the shape the lever measures. A response
  // that recorded the plan AND issued its first step by hand is already acting on it, and folding
  // would run that step a second time. Unknown (a sub-agent, a direct invocation) is not "alone".
  const calls = ctx.responseToolCalls;
  if (!calls || calls.length !== 1 || calls[0] !== "record_plan") return null;
  // The user steered while the plan was being written. Steering is read at the top of the next
  // iteration, so a folded run would carry out the whole plan before the model saw the message;
  // unfolded, the next call reads it first and can still change the plan.
  if ((getConfig().orchestration?.midTurnSteering ?? true) && turnSteeringManager.hasPending(ctx.sessionId)) return null;
  // A plan of the orchestrator's own work dispatches nothing; folding it would only add a report.
  if (!planHasDispatchableStep(plan)) return null;
  // Never past what the caller may call itself: the same reach check execute_plan applies per step.
  const reachable = !ctx.allowedTools
    || ctx.allowedTools.includes("execute_plan")
    || (ctx.loadableTools ?? []).includes("execute_plan");
  if (!reachable) return null;
  const cap = getPerTurnToolCallLimit("execute_plan");
  if (cap !== undefined && (ctx.getTurnToolCallCount?.("execute_plan") ?? 0) >= cap) return null;
  logAudit("plan_round_folded", {
    agentName: ctx.currentAgentName ?? "main",
    steps: plan.steps.length,
  }, { sessionId: ctx.sessionId, severity: "info" });
  return executeTool("execute_plan", {}, ctx);
}

/**
 * Returns a ToolResult to short-circuit the tool when the plan was not approved
 * (denied / timed out / channel missing-but-required-to-pause), or null to let
 * the orchestrator proceed (approved, or approval not required).
 */
async function maybeRequestPlanApproval(plan: TurnPlan, ctx: ToolContext, width: number): Promise<ToolResult | null> {
  const planApproval = getConfig().orchestration?.planApproval ?? false;
  if (!planApproval || (plan.riskTier !== "high" && !plan.wide)) return null;

  // No approval channel (e.g. autonomous scene) — proceed rather than block.
  const { approvalCallback } = ctx;
  if (!approvalCallback) return null;

  logAudit("plan_approval_requested", {
    agentName: ctx.currentAgentName ?? "main",
    riskTier: plan.riskTier,
    wide: plan.wide,
    parallelWidth: width,
    steps: plan.steps.length,
  }, { sessionId: ctx.sessionId, severity: "warn" });

  let approved: boolean;
  try {
    approved = await whilePersonDecides(ctx, (stopped) => approvalCallback("record_plan", {
      summary: "Approve this plan before the swarm executes it?",
      riskTier: plan.riskTier,
      wide: plan.wide,
      plan: renderTurnPlan(plan),
    }, { humanInLoopStep: false, signal: stopped }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const timedOut = /timed out/i.test(message);
    // The run was stopped while the plan waited: nobody said no to it.
    const withdrawn = /was withdrawn/i.test(message);
    logAudit("plan_approval_resolved", { outcome: timedOut ? "timeout" : withdrawn ? "cancelled" : "denied" }, { sessionId: ctx.sessionId, severity: "warn" });
    return {
      success: true,
      output: timedOut
        ? "Plan approval timed out. I have NOT executed this high-stakes plan. Tell me to proceed as-is, or what to change, and I will continue."
        : withdrawn
          ? "The run was stopped before the operator decided on this plan, so I have NOT executed it."
          : "The operator did not approve this plan, so I have NOT executed it. Revise it to address their concern, or ask the user what to change before proceeding.",
      metadata: { approved: false, timedOut },
    };
  }

  logAudit("plan_approval_resolved", { outcome: approved ? "approved" : "denied" }, { sessionId: ctx.sessionId, severity: approved ? "info" : "warn" });
  if (!approved) {
    return {
      success: true,
      output: "The operator did not approve this plan, so I have NOT executed it. Revise it to address their concern, or ask the user what to change before proceeding.",
      metadata: { approved: false },
    };
  }
  return null; // approved → proceed
}
