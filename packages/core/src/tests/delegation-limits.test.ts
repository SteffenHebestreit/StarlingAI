import { describe, expect, it } from "vitest";
import {
  agentPermitted,
  DEFAULT_MAX_AGENT_CALLS_PER_TURN,
  DEFAULT_MAX_TOTAL_DELEGATIONS_PER_TURN,
  mayDelegateTo,
} from "../tools/delegation-limits.js";
import type { ToolContext } from "../tools/registry.js";

const after = (counts: Record<string, number>, rest: Partial<ToolContext> = {}): ToolContext =>
  ({ sessionId: "s", workspacePath: "/w", _turnAgentCounts: new Map(Object.entries(counts)), ...rest });

describe("which agents a narrowed turn may use", () => {
  it("its own and the calculator, and every agent when nothing narrows it", () => {
    expect(agentPermitted(["researcher"], "researcher")).toBe(true);
    expect(agentPermitted(["researcher"], "calculator")).toBe(true);
    expect(agentPermitted(["researcher"], "shell_agent")).toBe(false);
    expect(agentPermitted([], "shell_agent")).toBe(false);
    expect(agentPermitted(undefined, "shell_agent")).toBe(true);
  });
});

/** A finished draft is given up for a calculation only when that calculation can still run. */
describe("whether a delegation would still run", () => {
  it("until the agent's own limit, or the one the turn raised for it", () => {
    expect(mayDelegateTo({ sessionId: "s", workspacePath: "/w" }, "calculator")).toBe(true);
    expect(mayDelegateTo(after({ calculator: DEFAULT_MAX_AGENT_CALLS_PER_TURN - 1 }), "calculator")).toBe(true);
    const used = { calculator: DEFAULT_MAX_AGENT_CALLS_PER_TURN };
    expect(mayDelegateTo(after(used), "calculator")).toBe(false);
    expect(mayDelegateTo(after(used), "researcher")).toBe(true);
    expect(mayDelegateTo(after(used, { _turnAgentRepeatLimitOverrides: { calculator: 4 } }), "calculator")).toBe(true);
  });

  it("until the turn's total over all agents", () => {
    const all = Object.fromEntries(Array.from({ length: DEFAULT_MAX_TOTAL_DELEGATIONS_PER_TURN }, (_, i) => [`agent_${i}`, 1]));
    expect(mayDelegateTo(after(all), "calculator")).toBe(false);
    expect(mayDelegateTo(after(all, { _turnTotalDelegationLimitOverride: 12 }), "calculator")).toBe(true);
  });
});
