/**
 * When the current turn began, as a tool sees it.
 *
 * Shared memory is keyed by the chat's session, so whatever one turn wrote is still there in the
 * next: research notes, and the results finished delegations leave for later ones. A reader that
 * wants only this turn's entries bounds them by this time.
 *
 * INVARIANT: imports only types, so any tool can use it.
 */
import type { ToolContext } from "./registry.js";

/**
 * The orchestrator's context carries turnStartedAt; a sub-agent's carries the turn's swarmState,
 * created fresh each turn. Undefined when neither says.
 */
export function turnStartMs(ctx: Pick<ToolContext, "turnStartedAt" | "swarmState">): number | undefined {
  if (typeof ctx.turnStartedAt === "number" && Number.isFinite(ctx.turnStartedAt)) return ctx.turnStartedAt;
  const fromSwarm = Date.parse(ctx.swarmState?.startedAt ?? "");
  return Number.isFinite(fromSwarm) ? fromSwarm : undefined;
}
