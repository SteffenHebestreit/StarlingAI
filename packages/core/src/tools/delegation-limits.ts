/** To whom one turn may delegate, and how often, to one agent and in all. The counts live on the
 *  ToolContext, which nested runs share. */
import { CALCULATOR_AGENT } from "../agent/calculator.js";
import type { ToolContext } from "./registry.js";

export const DEFAULT_MAX_AGENT_CALLS_PER_TURN = 2;
export const DEFAULT_MAX_TOTAL_DELEGATIONS_PER_TURN = 8;

/**
 * Whether a turn narrowed to certain agents (a scene's allowedAgents, `--agent NAME`) may hand a task to
 * this one. The calculator always: every turn is told to have its numbers worked out there, it reaches
 * nothing outside its sandbox, and no scene's list names it, so a scene's assistant was refused and
 * worked the number out itself. It is only permitted: a delegation that names nobody is still routed
 * among the turn's own agents.
 */
export function agentPermitted(allowedAgents: readonly string[] | undefined, agentName: string): boolean {
  return !allowedAgents || agentName === CALCULATOR_AGENT || allowedAgents.includes(agentName);
}

export function totalDelegationsThisTurn(ctx: ToolContext): number {
  return [...(ctx._turnAgentCounts?.values() ?? [])].reduce((sum, count) => sum + count, 0);
}

export function getPerAgentDelegationLimit(ctx: ToolContext, agentName: string): number {
  const override = ctx._turnAgentRepeatLimitOverrides?.[agentName];
  return Math.max(DEFAULT_MAX_AGENT_CALLS_PER_TURN, override ?? DEFAULT_MAX_AGENT_CALLS_PER_TURN);
}

export function getTotalDelegationLimit(ctx: ToolContext): number {
  return Math.max(DEFAULT_MAX_TOTAL_DELEGATIONS_PER_TURN, ctx._turnTotalDelegationLimitOverride ?? DEFAULT_MAX_TOTAL_DELEGATIONS_PER_TURN);
}

/** Whether a delegation to this agent would still run in this turn. */
export function mayDelegateTo(ctx: ToolContext, agentName: string): boolean {
  return (ctx._turnAgentCounts?.get(agentName) ?? 0) < getPerAgentDelegationLimit(ctx, agentName)
    && totalDelegationsThisTurn(ctx) < getTotalDelegationLimit(ctx);
}
