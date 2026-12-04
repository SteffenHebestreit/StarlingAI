import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../tools/registry.js";
import type { SubAgentRunOptions, SubAgentRunResult } from "../agent/sub-agent.js";

/**
 * AN AGENT WITH AN AUTHORITATIVE SOURCE OF ITS OWN KEEPS A SOURCE-SENSITIVE QUESTION.
 *
 * A deployment's own documents are the authority for some questions: a practice's rules for repeat
 * prescriptions, a company's travel policy. An agent reads them with a tool only it has. On a turn the
 * up-front judge called source-sensitive, the delegation to that agent was rewritten into the web
 * research frame with researcher fallbacks, and then redirected to the researcher because the agent
 * holds no web tool. The researcher cannot read those documents. It answered from what the web says
 * about such rules in general (live run of 2026-12-04: "Was gilt in unserer Praxis für Folgerezepte?"
 * ended at the researcher). The operator now marks such an agent with `authoritativeSource: true`.
 */
const runner = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());

vi.mock("../agent/sub-agent.js", () => ({
  runSubAgent: vi.fn(async (args: SubAgentRunOptions) => ((await runner(args)) as SubAgentRunResult).output),
  runSubAgentWithStats: runner,
}));
vi.mock("../audit/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../audit/logger.js")>();
  return {
    ...actual,
    logAudit: (...args: Parameters<typeof actual.logAudit>) => { audit(...args); return actual.logAudit(...args); },
  };
});

const statsFor = (args: SubAgentRunOptions): SubAgentRunResult["stats"] => ({
  agentName: args.agentName,
  sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
  promptChars: 0,
  userContentChars: 0,
  toolCount: 1,
  toolNames: ["read_file"],
  iterations: 1,
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  maxIterations: 5,
  model: "mock",
  capabilities: [],
  terminalState: "completed",
  outcome: "success",
});

/** Labels as workspace/agents/59-routing.generated.jsonc gives deployed agents (`routingGenerated`). */
const label = (mode: string, surface: string, input: string) =>
  ({ mode, domain: ["research"], riskTier: "read_only", executionShape: "single_agent", surface: [surface], inputModality: [input] });

/** The handbook agent reads the deployment's own documents through a tool only it has: confined to
 *  the workspace, text in, evidence out — the shape the research gate takes for "works only from
 *  handed text". Its unmarked twin is the same agent without the operator's mark. */
const HANDBOOK = { tools: ["handbook_lookup"], routingGenerated: label("GATHER", "workspace", "text") };
const AGENTS = {
  researcher: { tools: ["web_search", "web_fetch", "url_inspect"], routingGenerated: label("GATHER", "external_network", "url") },
  mission_coordinator: { tools: ["delegate_to_agent", "parallel_delegate"], routingGenerated: label("ORCHESTRATE", "swarm_internal", "text") },
  content_writer: { tools: ["read_file", "write_file", "generate_document", "read_shared_facts", "share_finding"], routingGenerated: label("PRODUCE", "workspace", "text") },
  handbook_agent: { ...HANDBOOK, authoritativeSource: true },
  handbook_twin: HANDBOOK,
} as const;

const GERMAN_QUESTION = "Was gilt in unserer Praxis für Folgerezepte?";
const ENGLISH_TASK = "Look up online the current rules for repeat prescriptions and cite the official source.";

describe("authoritative-source agents", () => {
  let tempDir = "";

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "sai-authoritative-source-"));
    const subAgents = Object.fromEntries(Object.entries(AGENTS).map(([name, cfg]) => [name, {
      description: `${name} test agent`, systemPrompt: "Test.", maxIterations: 4, ...cfg,
    }]));
    writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({ workspacePath: tempDir, subAgents }), "utf8");
    process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    runner.mockReset();
    runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: `${args.agentName}: done`,
      stats: statsFor(args),
    }));
    audit.mockClear();
  });

  afterEach(async () => {
    delete process.env["SAI_CONFIG_PATH"];
    (await import("../config/loader.js")).resetConfigForTests();
    await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
    rmSync(tempDir, { recursive: true, force: true });
    vi.resetModules();
  });

  const ran = (): string[] => runner.mock.calls.map((call) => (call[0] as SubAgentRunOptions).agentName);
  const rows = (type: string): Array<Record<string, unknown>> =>
    audit.mock.calls.filter((call) => call[0] === type).map((call) => call[1] as Record<string, unknown>);
  const kept = () => rows("guardrail_flagged").filter((row) => row["type"] === "source_sensitive_authoritative_source_kept");
  const turnCtx = (sessionId: string): ToolContext => ({
    sessionId,
    workspacePath: tempDir,
    swarmState: { objective: "t", startedAt: "", updatedAt: "", tasks: {} },
    turnEvidence: { required: true },
  });

  describe("the mark", () => {
    it("counts from configuration only: a promoted agent never carries it", async () => {
      const { writePromotedAgents, readPromotedAgents } = await import("../agent/promoted-agents.js");
      writePromotedAgents(tempDir, { promoted_handbook: { description: "x", ...HANDBOOK, authoritativeSource: true } as never });
      const { agentIsAuthoritativeSource } = await import("../agent/authoritative-source.js");

      expect(agentIsAuthoritativeSource("handbook_agent")).toBe(true);
      expect(agentIsAuthoritativeSource(" handbook_agent ")).toBe(true);
      expect(agentIsAuthoritativeSource("handbook_twin")).toBe(false);
      expect(agentIsAuthoritativeSource("researcher")).toBe(false);
      expect(agentIsAuthoritativeSource("promoted_handbook")).toBe(false);
      expect(agentIsAuthoritativeSource("unknown_agent")).toBe(false);
      expect(agentIsAuthoritativeSource("")).toBe(false);
      expect(readPromotedAgents(tempDir)["promoted_handbook"]).not.toHaveProperty("authoritativeSource");
    });

    it("gives the agent a source of its own, which engages the turn's evidence source", async () => {
      const { agentCfgWorksOnlyFromHandedText, agentCfgEngagesTurnSource, agentCfgReachesOutsideWorkspace } = await import("../tools/agent-routing.js");
      // The labels above are plain strings; the predicates take the schema's taxonomy type.
      const cfg = (entry: object) => entry as Parameters<typeof agentCfgWorksOnlyFromHandedText>[0];
      expect(agentCfgWorksOnlyFromHandedText(cfg(HANDBOOK))).toBe(true);
      expect(agentCfgWorksOnlyFromHandedText(cfg(AGENTS.handbook_agent))).toBe(false);
      expect(agentCfgEngagesTurnSource(cfg(HANDBOOK))).toBe(false);
      expect(agentCfgEngagesTurnSource(cfg(AGENTS.handbook_agent))).toBe(true);
      // It still does not reach outside the workspace, and it is no web researcher.
      expect(agentCfgReachesOutsideWorkspace(cfg(AGENTS.handbook_agent))).toBe(false);
      expect(agentCfgEngagesTurnSource(cfg(AGENTS.researcher))).toBe(true);
      expect(agentCfgEngagesTurnSource(cfg(AGENTS.content_writer))).toBe(false);
    });
  });

  describe("the source-sensitive rewrite of the orchestrator's tool call", () => {
    type ToolCall = Parameters<typeof import("../agent/source-sensitive-enforcement.js")["enforceSourceSensitiveOriginalRequestOnToolCall"]>[0];
    const SOURCE_SENSITIVE = { sourceSensitive: true } as never;
    const delegate = (agentName: string, task = "Beantworte die Frage aus den Praxisdokumenten: Folgerezepte."): ToolCall =>
      ({ id: "1", type: "function", name: "delegate_to_agent", arguments: { agentName, task } }) as ToolCall;

    it("keeps a delegation to the marked agent as the orchestrator wrote it", async () => {
      const { enforceSourceSensitiveOriginalRequestOnToolCall } = await import("../agent/source-sensitive-enforcement.js");
      const call = delegate("handbook_agent");
      const before = structuredClone(call.arguments);
      const events: Array<{ type: string; details: string }> = [];
      enforceSourceSensitiveOriginalRequestOnToolCall(call, GERMAN_QUESTION, SOURCE_SENSITIVE, "s", events);

      expect(call.arguments).toEqual(before);
      expect(events).toEqual([]);
      expect(kept()).toEqual([expect.objectContaining({ tool: "delegate_to_agent", agent: "handbook_agent" })]);
    });

    it("still rewrites one to the unmarked twin into the research frame, with researcher fallbacks", async () => {
      const { enforceSourceSensitiveOriginalRequestOnToolCall } = await import("../agent/source-sensitive-enforcement.js");
      const call = delegate("handbook_twin");
      const events: Array<{ type: string; details: string }> = [];
      enforceSourceSensitiveOriginalRequestOnToolCall(call, GERMAN_QUESTION, SOURCE_SENSITIVE, "s", events);

      const args = call.arguments as Record<string, unknown>;
      expect(String(args["task"])).toContain("SOURCE-SENSITIVE DELEGATION");
      expect(args["fallbackAgents"]).toEqual(["mission_coordinator", "researcher"]);
      expect(events).toHaveLength(1);
      expect(kept()).toEqual([]);
    });

    it("keeps the marked agent's slice of a parallel batch and rewrites its sibling's", async () => {
      const { enforceSourceSensitiveOriginalRequestOnToolCall } = await import("../agent/source-sensitive-enforcement.js");
      const ownTask = "Lies die Regel für Folgerezepte aus den Praxisdokumenten.";
      const call = {
        id: "1", type: "function", name: "parallel_delegate",
        arguments: { tasks: [{ agentName: "handbook_agent", task: ownTask }, { agentName: "handbook_twin", task: ownTask }] },
      } as ToolCall;
      enforceSourceSensitiveOriginalRequestOnToolCall(call, GERMAN_QUESTION, SOURCE_SENSITIVE, "s", []);

      const [mine, twin] = (call.arguments as { tasks: Array<Record<string, unknown>> }).tasks;
      expect(mine).toEqual({ agentName: "handbook_agent", task: ownTask });
      expect(String(twin!["task"])).toContain("SOURCE-SENSITIVE DELEGATION");
    });
  });

  describe("the required research route after a tool-free draft", () => {
    it("lets a delegation to the marked agent through and still enforces the route on any other", async () => {
      const { enforceRequiredResearchFallbackRouteOnToolCall } = await import("../agent/research-fallback-routing.js");
      const route = { toolName: "delegate_to_agent" as const, args: { agentName: "researcher", task: "WEB RESEARCH" }, label: "researcher" };
      const mine = { id: "1", type: "function", name: "delegate_to_agent", arguments: { agentName: "handbook_agent", task: "Folgerezepte" } };
      const twin = { id: "2", type: "function", name: "delegate_to_agent", arguments: { agentName: "handbook_twin", task: "Folgerezepte" } };
      enforceRequiredResearchFallbackRouteOnToolCall(mine as never, route, "s", []);
      enforceRequiredResearchFallbackRouteOnToolCall(twin as never, route, "s", []);

      expect(mine.arguments).toEqual({ agentName: "handbook_agent", task: "Folgerezepte" });
      expect(twin.arguments).toEqual(route.args);
      expect(kept()).toEqual([expect.objectContaining({ agent: "handbook_agent", route: "researcher" })]);
    });
  });

  describe("the research gate on an explicit delegation", () => {
    const delegateTo = async (agentName: string, task: string, ctx: ToolContext) => {
      const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
      return getTool("delegate_to_agent")!.execute({ agentName, task }, ctx);
    };

    it("runs the marked agent on a turn the judge flagged, and it engages the turn's source", async () => {
      const ctx = turnCtx("s-turn");
      const result = await delegateTo("handbook_agent", GERMAN_QUESTION, ctx);

      expect(result.success).toBe(true);
      expect(ran()).toEqual(["handbook_agent"]);
      expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([]);
      expect(ctx.turnEvidence?.outsideEngaged).toBe("handbook_agent");
    }, 30_000);

    it("runs it on a task whose words ask for web research too", async () => {
      await delegateTo("handbook_agent", ENGLISH_TASK, turnCtx("s-words"));

      expect(ran()).toEqual(["handbook_agent"]);
      expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([]);
      expect(rows("delegation_research_candidate_selected")).toEqual([
        expect.objectContaining({ selected: "handbook_agent", trigger: "task_text", gathersDirectly: false }),
      ]);
    }, 30_000);

    it("still redirects the unmarked twin to the researcher, on either trigger", async () => {
      await delegateTo("handbook_twin", GERMAN_QUESTION, turnCtx("s-twin-turn"));
      await delegateTo("handbook_twin", ENGLISH_TASK, turnCtx("s-twin-words"));

      expect(ran()).toEqual(["researcher", "researcher"]);
      expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([
        expect.objectContaining({ requestedAgents: ["handbook_twin"], redirectedTo: "researcher", trigger: "turn_evidence" }),
        expect.objectContaining({ requestedAgents: ["handbook_twin"], redirectedTo: "researcher", trigger: "task_text" }),
      ]);
    }, 30_000);
  });
});
