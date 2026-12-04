/**
 * Agents that answer from an authoritative source of their own (sub-agent config
 * `authoritativeSource`).
 *
 * On a turn the up-front judge calls source-sensitive, every delegation is steered to an agent that
 * gathers from the web: the delegation's task is rewritten into the research frame
 * (agent/source-sensitive-enforcement.ts), after a tool-free draft a delegation is rewritten to the
 * required research route (agent/research-fallback-routing.ts), and an explicit delegation to an agent
 * without web tools is redirected to a researcher (tools/sub-agent.ts). That is right for a fact the
 * web holds. It is wrong for one whose authority is the deployment's own documents, read by a tool
 * only one agent has: a practice's rules for repeat prescriptions, a company's travel policy. The
 * researcher cannot read those documents and answers from what the web says about such rules in
 * general, which is not the practice's or the company's rule.
 *
 * An operator marks such an agent. A delegation that names it then keeps its agent and its task on a
 * source-sensitive turn, and it engages the turn's evidence source as an agent that reaches outside
 * the workspace does (ctx.turnEvidence.outsideEngaged).
 *
 * The flag is the operator's vouch, so it counts only from configuration: a promoted agent is written
 * by the swarm (readPromotedAgents drops it).
 *
 * INVARIANT: a leaf (config only), so the cycle-free source-sensitive modules can import it.
 */
import { getConfig } from "../config/loader.js";

/** Whether an agent's configuration marks it as answering from an authoritative source of its own. */
export function agentCfgIsAuthoritativeSource(cfg: { authoritativeSource?: boolean } | undefined): boolean {
  return cfg?.authoritativeSource === true;
}

/** Config-backed {@link agentCfgIsAuthoritativeSource}, for a configured agent only. */
export function agentIsAuthoritativeSource(agentName: string): boolean {
  const name = agentName.trim();
  if (!name) return false;
  const subAgents = getConfig().subAgents ?? {};
  return Object.hasOwn(subAgents, name) && agentCfgIsAuthoritativeSource(subAgents[name]);
}
