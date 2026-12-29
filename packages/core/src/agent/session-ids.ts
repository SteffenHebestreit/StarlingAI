/**
 * Session ids of nested runs, and the session they belong to.
 *
 * A sub-agent run is `sub:<parent>:<agent>:<stamp>` (agent/sub-agent.ts, agent/container-entrypoint.ts),
 * a workflow run `workflow:<parent>:<scene>:<uuid>` (tools/workflow-catalog.ts). The parent may itself
 * be nested, and an ephemeral agent's name carries its own colon: `ephemeral:<name>`
 * (tools/ephemeral-agent-factory.ts). Seven hand-rolled copies of this parse cut at the last two
 * colons, so an ephemeral run resolved to `<parent>:ephemeral`: its shared findings went to a session
 * nobody else reads, and its audit events, steering and operator stops missed their turn (2026-10-07).
 */

/**
 * The namespaces of session ids the system mints for runs no chat client started: nested runs
 * (`sub:`, `workflow:`), A2A runs (`a2a-in:<user segment>:<id>` and `a2a-in:<uuid>` on the public
 * surface, `a2a:` on the legacy route, `a2a-out:` for calls to a peer), MCP and federation runs
 * (`mcp:<caller>:`, `fed:<issuer>:`), evaluations (`eval:`, `eval-judge:`, `scene-eval:`), the
 * self-improvement loop (`selfimprove:`) and `job:`, the namespace a job's runs act as. Such a run
 * has no session record, and its shared facts, peer messages and checkpoints live under its id.
 * Each ends in a colon, which an id a client may start a session under never has
 * (clientMayCreateSessionId in gateway/session-route-access.ts).
 */
export const INTERNAL_SESSION_ID_PREFIXES: readonly string[] = [
  "sub:", "workflow:", "a2a-in:", "a2a-out:", "a2a:", "mcp:", "fed:",
  "eval:", "eval-judge:", "scene-eval:", "selfimprove:", "job:",
];

/** The namespace of agents the ephemeral-agent factory mints; part of the agent name, not the parent. */
const EPHEMERAL_NAMESPACE = "ephemeral";

let lastRunStamp = 0;

/**
 * The stamp of a new sub-agent run: the time, or one more than the last. Two runs of one agent that a
 * fan-out starts in the same millisecond had the same id, and so one session on a computer, with the
 * person's yes to it.
 */
export function nextRunStamp(): number {
  lastRunStamp = Math.max(Date.now(), lastRunStamp + 1);
  return lastRunStamp;
}

/**
 * The session a nested run was started from, or null when `sessionId` carries none of `prefixes`.
 * A degenerate id without the full `<parent>:<name>:<stamp>` tail resolves to its body.
 */
export function parentSessionOf(sessionId: string, prefixes: readonly string[] = ["sub:"]): string | null {
  const prefix = prefixes.find((candidate) => sessionId.startsWith(candidate));
  if (!prefix) return null;
  const inner = sessionId.slice(prefix.length);
  const stampAt = inner.lastIndexOf(":");
  if (stampAt <= 0) return inner;
  let nameAt = inner.lastIndexOf(":", stampAt - 1);
  if (nameAt <= 0) return inner;
  if (prefix === "sub:") {
    const namespaceAt = inner.lastIndexOf(":", nameAt - 1);
    if (namespaceAt > 0 && inner.slice(namespaceAt + 1, nameAt) === EPHEMERAL_NAMESPACE) nameAt = namespaceAt;
  }
  return inner.slice(0, nameAt);
}

/**
 * The session a nested run belongs to: follow `sub:` hops (and `workflow:` hops too when passed in
 * `prefixes`) back to the first id that is neither.
 */
export function rootSessionOf(sessionId: string, prefixes: readonly string[] = ["sub:"]): string {
  let current = sessionId;
  for (;;) {
    const parent = parentSessionOf(current, prefixes);
    if (parent === null || parent === current) return current;
    current = parent;
  }
}

export interface AgentRun {
  sessionId: string;
  /** As its session id names it: `ephemeral:<name>` for an agent made on the fly. */
  agent: string;
}

/**
 * The specialists' runs a session id stands under: its own first, then the one that handed it the
 * work, and so on up. A workflow on the way names a scene, not an agent; a turn's own id gives none.
 */
export function agentRunsOf(sessionId: string): AgentRun[] {
  const runs: AgentRun[] = [];
  let current = sessionId;
  for (;;) {
    const parent = parentSessionOf(current, ["sub:", "workflow:"]);
    if (parent === null || parent === current) return runs;
    // `sub:<parent>:<agent>:<stamp>`
    const own = current.startsWith("sub:") ? current.slice("sub:".length + parent.length + 1) : "";
    const stampAt = own.lastIndexOf(":");
    if (stampAt > 0) runs.push({ sessionId: current, agent: own.slice(0, stampAt) });
    current = parent;
  }
}

/** The chat a nested session id belongs to: `sub:<parent>:<agent>:<ts>` and
 *  `workflow:<parent>:<name>:<uuid>` embed their parent, at any depth. */
export function owningChatSessionId(sessionId: string): string {
  return rootSessionOf(sessionId, ["sub:", "workflow:"]);
}
