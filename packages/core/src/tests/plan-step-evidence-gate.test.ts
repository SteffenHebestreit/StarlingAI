import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../tools/registry.js";
import type { SubAgentRunOptions, SubAgentRunResult } from "../agent/sub-agent.js";
import type { TurnPlan } from "../agent/turn-plan.js";

/**
 * A PLAN STEP NAMING AN AGENT THAT CANNOT GATHER IS REDIRECTED BY STRUCTURE, NOT BY ITS WORDS.
 *
 * E2E 2026-10-07: on a turn the up-front judge flagged as needing outside facts, the orchestrator's
 * plan named web_coder — which cannot read a web page — for "Die Website … abrufen und … durchsuchen".
 * The research gate in executeDelegationWithFallback is the one place that replaces such an agent,
 * and it fired only on an English verb+noun shape: the English twin (dee3be85) went to researcher,
 * the three German runs (2f31f387, 9ddd881f, f4fdf38e) ran web_coder and answered "not available".
 * The gate now also arms on the judge's verdict, for an agent confined to the workspace that works
 * only from the text it is handed, while nothing this turn has reached outside the workspace.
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

/**
 * Taxonomy labels as workspace/agents/59-routing.generated.jsonc gives the deployed agents: under
 * `routingGenerated`, the key every one of them carries. An authored `routing` block here would let
 * a predicate that read only that key pass these tests while it classified no deployed agent at all.
 */
const label = (mode: string, surface: string, input: string) =>
  ({ mode, domain: ["software"], riskTier: "read_only", executionShape: "single_agent", surface: [surface], inputModality: [input] });

const AGENTS = {
  researcher: { tools: ["web_search", "web_fetch", "url_inspect"], routingGenerated: label("GATHER", "external_network", "url") },
  browser_agent: { tools: ["browser_navigate", "browser_snapshot"], routingGenerated: label("ACT", "browser", "url") },
  web_coder: { tools: ["read_file", "write_file", "generate_website", "verify_page", "read_shared_facts", "share_finding"], routingGenerated: label("PRODUCE", "workspace", "text") },
  content_writer: { tools: ["read_file", "write_file", "generate_document", "read_shared_facts", "share_finding"], routingGenerated: label("PRODUCE", "workspace", "text") },
  mail_agent: { tools: ["mail_search", "mail_read", "read_shared_facts", "share_finding"], routingGenerated: label("ACT", "user_channel", "live_system") },
  code_analyst: { tools: ["read_file", "grep_files", "read_shared_facts", "share_finding"], routingGenerated: label("GATHER", "workspace", "codebase") },
  vision_browser_analyst: { tools: ["browser_snapshot", "browser_screenshot", "read_shared_facts", "share_finding", "write_file", "edit_file"], routingGenerated: label("GATHER", "browser", "image") },
  data_analyst: { tools: ["read_file", "spreadsheet_read", "json_query", "read_shared_facts", "share_finding", "write_file"], routingGenerated: label("GATHER", "workspace", "structured_data") },
  document_intake: { tools: ["extract_file_content", "read_file", "spreadsheet_read", "read_shared_facts", "share_finding", "write_file"], routingGenerated: label("GATHER", "workspace", "file_upload") },
  computer_use_agent: { tools: ["computer_snapshot", "computer_click", "vscode_run_terminal_command", "http_request", "share_finding"], routingGenerated: label("ACT", "desktop_host", "live_system") },
} as const;

/** The live 2f31f387 plan, verbatim. */
const GERMAN_STEP = "Die Website http://www.nordlicht-werkzeuge.test/ abrufen und nach Informationen zu Gründungsjahr und Mitarbeiterzahl durchsuchen.";
const GERMAN_OBJECTIVE = "Gründungsdatum und Mitarbeiterzahl der Nordlicht Werkzeuge GmbH aus der Firmenwebsite ermitteln.";

describe("the research gate's turn trigger", () => {
  let tempDir = "";

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "sai-evidence-gate-"));
    const subAgents = Object.fromEntries(Object.entries(AGENTS).map(([name, cfg]) => [name, {
      description: `${name} test agent`, systemPrompt: "Test.", maxIterations: 4, ...cfg,
    }]));
    // A scene its one leaf agent runs alone (the "Use <agent> to" bootstrap), so it runs through the
    // mocked runner rather than a nested turn.
    const scenes = {
      company_facts: {
        description: "Reads a company's own website for its founding year and headcount.",
        task: "Use researcher to read the company's website and report its founding year and headcount.",
        allowedAgents: ["researcher"],
      },
    };
    writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({ workspacePath: tempDir, subAgents, scenes }), "utf8");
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
    vi.doUnmock("../tools/agent-routing.js");
    vi.doUnmock("../agent/routing-english.js");
    delete process.env["SAI_CONFIG_PATH"];
    (await import("../config/loader.js")).resetConfigForTests();
    await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
    rmSync(tempDir, { recursive: true, force: true });
    vi.resetModules();
  });

  const ran = (): string[] => runner.mock.calls.map((call) => (call[0] as SubAgentRunOptions).agentName);
  const rows = (type: string): Array<Record<string, unknown>> =>
    audit.mock.calls.filter((call) => call[0] === type).map((call) => call[1] as Record<string, unknown>);
  const turnCtx = (sessionId: string, extra: Partial<ToolContext> = {}): ToolContext => ({
    sessionId,
    workspacePath: tempDir,
    swarmState: { objective: "t", startedAt: "", updatedAt: "", tasks: {} },
    turnEvidence: { required: true },
    ...extra,
  });
  /** A swarm state holding one finished task that ran on `agentName`, as a turn carries it from the one before. */
  const swarmDrivenBy = (agentName: string): NonNullable<ToolContext["swarmState"]> => ({
    objective: "t", startedAt: "", updatedAt: "",
    tasks: { task_prev: { id: "task_prev", title: "Open the account page", status: "completed", dependsOn: [], selectedAgent: agentName, attempts: [{ agentName, status: "completed", startedAt: "" }] } },
  });
  const plan = (objective: string, steps: TurnPlan["steps"]): TurnPlan => ({
    objective, steps, acceptanceCriteria: [], stopConditions: [], riskTier: "high", wide: false, createdAt: new Date(0).toISOString(),
  });
  const executePlan = async (sessionId: string, recorded: TurnPlan, ctx: ToolContext) => {
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js"), import("../tools/plan-executor.js")]);
    await (await import("../agent/turn-plan.js")).persistTurnPlan(sessionId, recorded);
    return getTool("execute_plan")!.execute({}, ctx);
  };

  it("redirects the live German web_coder step to researcher on a turn the judge flagged", async () => {
    const result = await executePlan("s-de", plan(GERMAN_OBJECTIVE, [{ id: "s1", kind: "delegate", agent: "web_coder", description: GERMAN_STEP }]), turnCtx("s-de"));

    expect(result.success).toBe(true);
    expect(ran()).toEqual(["researcher"]);
    expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([
      expect.objectContaining({ requestedAgents: ["web_coder"], redirectedTo: "researcher", trigger: "turn_evidence" }),
    ]);
    expect(rows("delegation_research_candidate_selected")).toEqual([
      expect.objectContaining({ selected: "researcher", trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("keeps the step on web_coder when the turn carries no verdict — the trigger is the judge, not the words", async () => {
    const ctx = turnCtx("s-no-verdict");
    delete ctx.turnEvidence;
    await executePlan("s-no-verdict", plan(GERMAN_OBJECTIVE, [{ id: "s1", kind: "delegate", agent: "web_coder", description: GERMAN_STEP }]), ctx);

    expect(ran()).toEqual(["web_coder"]);
  }, 30_000);

  it("still redirects the English twin (dee3be85), and says the task's words armed it", async () => {
    await executePlan("s-en", plan(
      "Find the founding date and number of employees of Nordlicht Werkzeuge GmbH from their website.",
      [{ id: "s1", kind: "delegate", agent: "web_coder", description: "Fetch the company website and extract founding date and employee count" }],
    ), turnCtx("s-en"));

    expect(ran()).toEqual(["researcher"]);
    expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([
      expect.objectContaining({ redirectedTo: "researcher", trigger: "task_text" }),
    ]);
  }, 30_000);

  it("leaves a builder alone when the plan names its own gatherer — even in the same parallel group", async () => {
    await executePlan("s-group", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "delegate", agent: "researcher", description: "Die Website abrufen und die Angaben belegen.", parallelGroup: 1 },
      { id: "s2", kind: "delegate", agent: "web_coder", description: "Eine Übersichtsseite mit den Angaben bauen.", parallelGroup: 1 },
    ]), turnCtx("s-group"));

    expect(ran().sort()).toEqual(["researcher", "web_coder"]);
    expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([]);
  }, 30_000);

  it("leaves a builder alone when it depends on the gathering step", async () => {
    await executePlan("s-chain", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "delegate", agent: "researcher", description: "Die Website abrufen und die Angaben belegen." },
      { id: "s2", kind: "delegate", agent: "web_coder", description: "Eine Übersichtsseite mit den Angaben bauen.", dependsOn: ["s1"] },
    ]), turnCtx("s-chain"));

    expect(ran()).toEqual(["researcher", "web_coder"]);
  }, 30_000);

  // A build verb outside the gate's bilingual mutation list, so the render exemption cannot be what
  // keeps a builder on its step — the mechanism under test has to.
  const FRENCH_BUILD = "Construire une page de synthèse avec ces informations.";

  it("leaves a builder alone when the plan's gatherer comes LATER in plan order (the plan is the batch, not the round)", async () => {
    await executePlan("s-later", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "delegate", agent: "web_coder", description: FRENCH_BUILD },
      { id: "s2", kind: "delegate", agent: "researcher", description: GERMAN_STEP },
    ]), turnCtx("s-later"));

    expect(ran()).toEqual(["web_coder", "researcher"]);
  }, 30_000);

  it("leaves a builder alone when the plan reaches outside by other means: a workflow step, or a web tool it calls itself", async () => {
    await import("../tools/workflow-catalog.js");
    await executePlan("s-reuse", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "delegate", agent: "web_coder", description: FRENCH_BUILD },
      { id: "s2", kind: "reuse", workflow: "company_facts", description: "Die Angaben über den gespeicherten Ablauf holen.", dependsOn: ["s1"] },
    ]), turnCtx("s-reuse"));
    // A turn that may call web_fetch. No such tool is registered here, so the step fails when it is
    // reached: only its place in the plan counts.
    await executePlan("s-direct", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "delegate", agent: "web_coder", description: FRENCH_BUILD },
      { id: "s2", kind: "direct", tool: "web_fetch", toolArgs: { url: "http://www.nordlicht-werkzeuge.test/" }, description: "Die Website abrufen.", dependsOn: ["s1"] },
    ]), turnCtx("s-direct", { allowedTools: ["delegate_to_agent", "web_fetch"] }));

    // web_coder, then the workflow's own agent; web_coder again for the second plan.
    expect(ran()).toEqual(["web_coder", "researcher", "web_coder"]);
  }, 30_000);

  /** What a turn the judge flagged may call: its tool mode is orchestration_only, which offers no web tool and loads none. */
  const judgedTurnTools = async (): Promise<Partial<ToolContext>> => {
    const tools = await import("../agent/default-tools.js");
    const { isWebReachingToolName } = await import("../tools/agent-routing.js");
    // The premise, read from the lists themselves: the getters below leave out every tool this file
    // never registers, web_fetch included, so they cannot show it.
    expect([...tools.ALWAYS_AVAILABLE_MAIN_TOOL_NAMES, ...tools.ORCHESTRATION_TOOL_NAMES].filter(isWebReachingToolName)).toEqual([]);
    return { allowedTools: tools.getMainAssistantToolNames("orchestration_only"), loadableTools: tools.getLoadableDirectMainToolNames("orchestration_only") };
  };

  // 2f31f387 again, behind an outside step that never runs: counted as the plan's own way out, it
  // exempted every step, and web_coder kept the fetch it cannot do.
  it("redirects the step when the plan's web-tool step is one this turn may not call", async () => {
    await Promise.all([import("../tools/sub-agent.js"), import("../tools/workflow-catalog.js")]);
    const tools = await judgedTurnTools();
    const result = await executePlan("s-fetch-refused", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "direct", tool: "web_fetch", toolArgs: { url: "http://www.nordlicht-werkzeuge.test/" }, description: "Die Website abrufen." },
      { id: "s2", kind: "delegate", agent: "web_coder", description: GERMAN_STEP },
    ]), turnCtx("s-fetch-refused", tools));

    expect(result.output).toContain("'web_fetch' is not in this agent's allowed tool set");
    expect(ran()).toEqual(["researcher"]);
  }, 30_000);

  it("redirects the step when the plan's reuse step names no workflow, or one that does not exist", async () => {
    await Promise.all([import("../tools/sub-agent.js"), import("../tools/workflow-catalog.js")]);
    const tools = await judgedTurnTools();
    await executePlan("s-reuse-unnamed", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "reuse", description: "Den gespeicherten Ablauf für Firmenangaben nutzen." },
      { id: "s2", kind: "delegate", agent: "web_coder", description: GERMAN_STEP },
    ]), turnCtx("s-reuse-unnamed", tools));
    const unknown = await executePlan("s-reuse-unknown", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "reuse", workflow: "firmen_recherche", description: "Den gespeicherten Ablauf für Firmenangaben nutzen." },
      { id: "s2", kind: "delegate", agent: "web_coder", description: GERMAN_STEP },
    ]), turnCtx("s-reuse-unknown", tools));

    expect(unknown.output).toContain('no workflow named "firmen_recherche" exists');
    expect(ran()).toEqual(["researcher", "researcher"]);
  }, 30_000);

  /**
   * Every run writes a file, so a writer's report counts as done and the step after it runs, and
   * the researcher records what it found as a shared fact, as the real one does.
   */
  const agentsDeliver = () => runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
    output: args.agentName === "researcher" ? "researcher: done\nFACT: founding_year = 1987 (impressum)" : `${args.agentName}: done`,
    stats: { ...statsFor(args), toolNames: ["write_file"] },
  }));

  // The scheduler runs a plan by its dependsOn edges, not in the order the model listed the steps.
  // Picked in list order, the gather point was the final build here: the report ran first, exempt and
  // without evidence, and then the build was sent to research — neither deliverable was made.
  it("gathers at the first handed-text step the plan RUNS, not the first it lists", async () => {
    agentsDeliver();
    // The build is handed the report's result, the redirect's routing note included. That note's
    // wording arms the gate's English task-text trigger, which stays out only for a build that
    // renders facts already shared (the render exemption) — with or without a verdict. Hence a build
    // verb the exemption knows here, not FRENCH_BUILD.
    await executePlan("s-run-order", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "delegate", agent: "web_coder", description: "Eine Übersichtsseite mit den Angaben bauen.", dependsOn: ["s2"] },
      { id: "s2", kind: "delegate", agent: "content_writer", description: "Die Angaben als kurzen Bericht schreiben." },
    ]), turnCtx("s-run-order"));

    expect(ran()).toEqual(["researcher", "web_coder"]);
    expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([
      expect.objectContaining({ requestedAgents: ["content_writer"], redirectedTo: "researcher", trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("does not hold the gather point for a step waiting on the orchestrator's own work", async () => {
    agentsDeliver();
    const ctx = turnCtx("s-waiting");
    // s1 is the orchestrator's own (no tool), so s2 waits for the next execute_plan call and s3 runs
    // first. Held by s2, the gather point let the report run without evidence, and the build was then
    // sent to research when the orchestrator came back.
    await executePlan("s-waiting", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "direct", description: "Den Aufbau der Seite festlegen." },
      { id: "s2", kind: "delegate", agent: "web_coder", description: FRENCH_BUILD, dependsOn: ["s1"] },
      { id: "s3", kind: "delegate", agent: "content_writer", description: "Die Angaben als kurzen Bericht schreiben." },
    ]), ctx);
    const { getTool } = await import("../tools/registry.js");
    await getTool("execute_plan")!.execute({ completed: ["s1"] }, ctx);

    expect(ran()).toEqual(["researcher", "web_coder"]);
  }, 30_000);

  it("leaves a builder slice alone when a sibling slice gathers, whichever finishes its checks first", async () => {
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("parallel_delegate")!.execute({ tasks: [
      { agentName: "web_coder", task: FRENCH_BUILD },
      { agentName: "researcher", task: "Find the official website and its pricing page." },
    ] }, turnCtx("s-slices"));

    expect(ran().sort()).toEqual(["researcher", "web_coder"]);
  }, 30_000);

  it("never touches an agent with an outside source of its own (mailbox), or with a local source (codebase)", async () => {
    // Called by hand, not through a plan: the gate's own eligibility check is the only filter here.
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ agentName: "mail_agent", task: GERMAN_STEP }, turnCtx("s-mail"));
    await getTool("delegate_to_agent")!.execute({ agentName: "code_analyst", task: GERMAN_STEP }, turnCtx("s-code"));

    expect(ran()).toEqual(["mail_agent", "code_analyst"]);
  }, 30_000);

  it("leaves the builder alone once the session already holds shared facts", async () => {
    await (await import("../swarm/memory.js")).writeSharedFact("s-facts", "founding_year", "1987 (impressum)");
    await executePlan("s-facts", plan(GERMAN_OBJECTIVE, [{ id: "s1", kind: "delegate", agent: "web_coder", description: FRENCH_BUILD }]), turnCtx("s-facts"));

    expect(ran()).toEqual(["web_coder"]);
  }, 30_000);

  it("redirects once per turn: the plan's first handed-text step only", async () => {
    await executePlan("s-two", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "delegate", agent: "web_coder", description: GERMAN_STEP },
      { id: "s2", kind: "delegate", agent: "content_writer", description: "Die Angaben als kurzen Bericht schreiben." },
    ]), turnCtx("s-two"));

    expect(ran()).toEqual(["researcher", "content_writer"]);
  }, 30_000);

  it("keeps a later delegation on its agent once the turn has engaged an outside source (no facts shared)", async () => {
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    const ctx = turnCtx("s-latch");
    await getTool("delegate_to_agent")!.execute({ agentName: "researcher", task: "Die Website abrufen und die Angaben belegen." }, ctx);
    await getTool("delegate_to_agent")!.execute({ agentName: "web_coder", task: FRENCH_BUILD }, ctx);

    expect(ran()).toEqual(["researcher", "web_coder"]);
    expect(ctx.turnEvidence?.outsideEngaged).toBe("researcher");
  }, 30_000);

  it("keeps a later delegation on its agent once an outside agent ran as a FALLBACK (the dispatch claims the turn's outside source)", async () => {
    // web_coder fails and researcher, named only as its fallback, takes the step. The claim made
    // when a delegation is decided names the first agent asked for (web_coder), so only the claim at
    // dispatch records that researcher ran, and with no facts shared it is all that holds the next
    // builder on its step.
    let webCoderRuns = 0;
    runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const failed = args.agentName === "web_coder" && webCoderRuns++ === 0;
      return {
        output: failed ? "web_coder: could not finish the page." : `${args.agentName}: done`,
        stats: { ...statsFor(args), toolNames: ["write_file"], ...(failed ? { outcome: "failure" as const } : {}) },
      };
    });
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    const ctx = turnCtx("s-fallback");
    await getTool("delegate_to_agent")!.execute({ agentName: "web_coder", fallbackAgents: ["researcher"], task: FRENCH_BUILD }, ctx);
    await getTool("delegate_to_agent")!.execute({ agentName: "web_coder", task: GERMAN_STEP }, ctx);

    expect(ran()).toEqual(["web_coder", "researcher", "web_coder"]);
    expect(ctx.turnEvidence?.outsideEngaged).toBe("researcher");
  }, 30_000);

  it("redirects one of two delegations racing through the gate, never both", async () => {
    // The runtime dispatches one response's calls in order; this pins the re-read of the turn's
    // outside source after the facts read for any caller that does not.
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    const ctx = turnCtx("s-race");
    await Promise.all([
      getTool("delegate_to_agent")!.execute({ agentName: "web_coder", task: GERMAN_STEP }, ctx),
      getTool("delegate_to_agent")!.execute({ agentName: "content_writer", task: "Die Angaben als kurzen Bericht schreiben." }, ctx),
    ]);

    expect(ran().filter((agent) => agent === "researcher")).toHaveLength(1);
    expect(rows("delegation_explicit_redirected_research_incapable")).toHaveLength(1);
  }, 30_000);

  // A catalog agent's dispatch is not the only way a turn reaches outside. A workflow's agents, and
  // an ephemeral agent (no catalog taxonomy, so it counts as reaching outside), never pass that
  // dispatch — each claims the turn's outside source itself. The mocked runs share no facts, so
  // without the claim the facts guard cannot hold the builder either.
  it("keeps a builder on its step after a workflow ran this turn", async () => {
    const { getTool } = await import("../tools/registry.js");
    await Promise.all([import("../tools/sub-agent.js"), import("../tools/workflow-catalog.js")]);
    const ctx = turnCtx("s-workflow");
    const workflow = await getTool("run_workflow")!.execute({ name: "company_facts", workflowType: "scene" }, ctx);
    await getTool("delegate_to_agent")!.execute({ agentName: "web_coder", task: FRENCH_BUILD }, ctx);

    expect(workflow.success).toBe(true);
    expect(ran()).toEqual(["researcher", "web_coder"]);
    expect(ctx.turnEvidence?.outsideEngaged).toBe("workflow:company_facts");
  }, 30_000);

  it("keeps a builder on its step after the orchestrator ran an ephemeral agent of its own", async () => {
    const { getTool } = await import("../tools/registry.js");
    await Promise.all([import("../tools/sub-agent.js"), import("../tools/ephemeral-agent-factory.js")]);
    const ctx = turnCtx("s-ephemeral");
    await getTool("create_ephemeral_agent")!.execute({
      agentName: "site_reader",
      description: "Reads one company's website.",
      systemPrompt: "You read the website and report what it states, with the page you read it on.",
      tools: ["web_search", "web_fetch"],
      task: GERMAN_STEP,
    }, ctx);
    await getTool("delegate_to_agent")!.execute({ agentName: "web_coder", task: FRENCH_BUILD }, ctx);

    expect(ran()).toEqual(["ephemeral:site_reader", "web_coder"]);
    expect(ctx.turnEvidence?.outsideEngaged).toBe("ephemeral:site_reader");
  }, 30_000);

  it("keeps a builder on its step after the architect fallback ran an ephemeral agent", async () => {
    // The deployment this models configures a catalog architect, which the fallback asks in place of
    // the built-in one.
    const configFile = join(tempDir, "starlingai.json");
    const withArchitect = JSON.parse(readFileSync(configFile, "utf8")) as { subAgents: Record<string, unknown>; agents?: { ephemeralGeneration?: Record<string, unknown> } };
    withArchitect.subAgents["agent_architect"] = { description: "Designs ephemeral agents.", systemPrompt: "Return the agent spec as JSON.", tools: [], maxIterations: 1 };
    withArchitect.agents = { ...withArchitect.agents, ephemeralGeneration: { ...withArchitect.agents?.ephemeralGeneration, architectAgentName: "agent_architect" } };
    writeFileSync(configFile, JSON.stringify(withArchitect), "utf8");
    (await import("../config/loader.js")).resetConfigForTests();
    runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: args.agentName === "agent_architect"
        ? JSON.stringify({ agentName: "site_scout", description: "Reads one website.", systemPrompt: "Read the site and report.", tools: ["web_search", "web_fetch"], maxIterations: 3 })
        : `${args.agentName}: done`,
      stats: statsFor(args),
    }));
    const { getTool } = await import("../tools/registry.js");
    const [, { runArchitectFallback }] = await Promise.all([import("../tools/sub-agent.js"), import("../tools/ephemeral-agent-factory.js")]);
    const ctx = turnCtx("s-architect");
    const architect = await runArchitectFallback(GERMAN_STEP, ctx);
    await getTool("delegate_to_agent")!.execute({ agentName: "web_coder", task: FRENCH_BUILD }, ctx);

    expect(architect?.success).toBe(true);
    expect(ran()).toEqual(["agent_architect", "ephemeral:site_scout", "web_coder"]);
    expect(ctx.turnEvidence?.outsideEngaged).toBe("ephemeral:site_scout");
  }, 30_000);

  it("never dead-ends: with no research agent this turn may dispatch, the named agent keeps the step", async () => {
    const result = await executePlan("s-scoped", plan(GERMAN_OBJECTIVE, [{ id: "s1", kind: "delegate", agent: "web_coder", description: GERMAN_STEP }]),
      turnCtx("s-scoped", { allowedAgents: ["web_coder"] }));

    expect(result.metadata?.["failed"]).toBe(0);
    expect(ran()).toEqual(["web_coder"]);
    expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([
      expect.objectContaining({ redirectedTo: null, trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("applies the same rule to a delegation the orchestrator makes by hand, and to a lone parallel slice", async () => {
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ agentName: "web_coder", task: GERMAN_STEP }, turnCtx("s-direct"));
    await getTool("parallel_delegate")!.execute({ tasks: [{ agentName: "web_coder", task: GERMAN_STEP }] }, turnCtx("s-slice"));
    await getTool("parallel_delegate")!.execute({ tasks: [
      { agentName: "researcher", task: "Die Website abrufen und die Angaben belegen." },
      { agentName: "web_coder", task: "Eine Übersichtsseite mit den Angaben bauen." },
    ] }, turnCtx("s-pair"));

    expect(ran().slice(0, 2)).toEqual(["researcher", "researcher"]);
    expect(ran().slice(2).sort()).toEqual(["researcher", "web_coder"]);
  }, 30_000);

  it("applies the plan's rule to a task graph: a lone builder node gathers, a builder beside a gathering node keeps its agent", async () => {
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("run_task_graph")!.execute({
      objective: GERMAN_OBJECTIVE,
      nodes: [{ id: "fetch", agentName: "web_coder", task: GERMAN_STEP }],
    }, turnCtx("s-graph-alone"));
    await getTool("run_task_graph")!.execute({
      objective: GERMAN_OBJECTIVE,
      nodes: [
        { id: "build", agentName: "web_coder", task: FRENCH_BUILD },
        { id: "fetch", agentName: "researcher", task: GERMAN_STEP, dependsOn: ["build"] },
      ],
    }, turnCtx("s-graph-pair"));

    expect(ran()).toEqual(["researcher", "web_coder", "researcher"]);
  }, 30_000);

  it("gathers at the first handed-text node a task graph STARTS, not the first it lists", async () => {
    agentsDeliver();
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("run_task_graph")!.execute({
      objective: GERMAN_OBJECTIVE,
      nodes: [
        { id: "build", agentName: "web_coder", task: FRENCH_BUILD, dependsOn: ["report"] },
        { id: "report", agentName: "content_writer", task: "Die Angaben als kurzen Bericht schreiben." },
      ],
    }, turnCtx("s-graph-order"));

    expect(ran()).toEqual(["researcher", "web_coder"]);
  }, 30_000);

  // ── An agent that only reads the open browser tab ──────────────────────────────────────────────
  // c172d755 (E2E 2026-10-08): search_agents ranked vision_browser_analyst first, the plan named it
  // for both site steps, and it read a page another session had left in the shared tab. It holds
  // browser_snapshot and browser_screenshot only; its taxonomy names the browser as its one surface.

  it("redirects a plan step naming the tab reader to researcher on a turn the judge flagged (c172d755)", async () => {
    await executePlan("s-tab", plan(GERMAN_OBJECTIVE, [{ id: "s1", kind: "delegate", agent: "vision_browser_analyst", description: GERMAN_STEP }]), turnCtx("s-tab"));

    expect(ran()).toEqual(["researcher"]);
    expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([
      expect.objectContaining({ requestedAgents: ["vision_browser_analyst"], redirectedTo: "researcher", trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("leaves the tab reader on its step behind browser_agent, and on a turn with no verdict", async () => {
    await executePlan("s-tab-behind", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "delegate", agent: "browser_agent", description: GERMAN_STEP },
      { id: "s2", kind: "delegate", agent: "vision_browser_analyst", description: "Die geöffnete Seite auslesen und die Angaben belegen.", dependsOn: ["s1"] },
    ]), turnCtx("s-tab-behind"));
    const ctx = turnCtx("s-tab-no-verdict");
    delete ctx.turnEvidence;
    await executePlan("s-tab-no-verdict", plan(GERMAN_OBJECTIVE, [{ id: "s1", kind: "delegate", agent: "vision_browser_analyst", description: GERMAN_STEP }]), ctx);

    expect(ran()).toEqual(["browser_agent", "vision_browser_analyst", "vision_browser_analyst"]);
    expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([]);
  }, 30_000);

  it("redirects every tab-reader step of the plan, not only its gather point (c172d755)", async () => {
    // Both of the live plan's site steps named the tab reader. The gather point went to researcher,
    // which reads with web_fetch and leaves the tab where it was, and the other step ran exempt.
    await executePlan("s-tab-pair", plan(GERMAN_OBJECTIVE, [
      { id: "s1", kind: "delegate", agent: "vision_browser_analyst", description: GERMAN_STEP },
      { id: "s2", kind: "delegate", agent: "vision_browser_analyst", description: "Die Seite http://www.nordlicht-werkzeuge.test/preise.html auslesen und die Preise belegen." },
    ]), turnCtx("s-tab-pair"));

    expect(ran()).toEqual(["researcher", "researcher"]);
    expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([
      expect.objectContaining({ requestedAgents: ["vision_browser_analyst"], redirectedTo: "researcher", trigger: "turn_evidence" }),
      expect.objectContaining({ requestedAgents: ["vision_browser_analyst"], redirectedTo: "researcher", trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("redirects a second call to the tab reader after the first was redirected and shared its facts", async () => {
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    const ctx = turnCtx("s-tab-again");
    await getTool("delegate_to_agent")!.execute({ agentName: "vision_browser_analyst", task: GERMAN_STEP }, ctx);
    await (await import("../swarm/memory.js")).writeSharedFact("s-tab-again", "founding_year", "1987 (impressum)");
    // A file to write as well: the tab reader renders from the tab, so the render exemption is not its.
    await getTool("delegate_to_agent")!.execute({ agentName: "vision_browser_analyst", task: "Die Preisseite auslesen und die Preise in preise.md schreiben." }, ctx);

    expect(ran()).toEqual(["researcher", "researcher"]);
  }, 30_000);

  it("lets the tab reader read a page the session's browser agent opened in the turn before", async () => {
    // The previous turn's browser_agent task, carried into this turn's swarm state as the runtime does.
    await (await import("../swarm/memory.js")).writeSharedFact("s-tab-carried", "account_url", "http://www.nordlicht-werkzeuge.test/konto (browser_agent)");
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ agentName: "vision_browser_analyst", task: "Die geöffnete Kontoseite auslesen und den Saldo belegen." },
      turnCtx("s-tab-carried", { swarmState: swarmDrivenBy("browser_agent") }));

    expect(ran()).toEqual(["vision_browser_analyst"]);
  }, 30_000);

  // 71d42257 (E2E 2026-10-10): the orchestrator called delegate_to_agent with no agentName after a
  // search_agents call that ranked the tab reader first, and the runtime filled in that top match
  // with the search's suggested fallbacks (reuse_search_agents_top_result). The queue held gatherers
  // behind the tab reader, so a rule for tab readers alone never applied: it read about:blank five
  // times and described a page it never saw.
  /** The call as the runtime's recovery leaves it: the top match named, the suggested fallbacks behind it. */
  const RECOVERED_SITE_CALL = {
    agentName: "vision_browser_analyst",
    fallbackAgents: ["browser_agent", "researcher", "document_intake"],
    task: "Besuche die Website http://www.nordlicht-werkzeuge.test/ und ermittle Gründungsjahr und Mitarbeiterzahl.",
    deliverable: "answer",
  };

  it("runs the gatherer behind the tab reader first when the runtime filled in the search's top match (71d42257)", async () => {
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute(RECOVERED_SITE_CALL, turnCtx("s-tab-recovered"));

    expect(ran()).toEqual(["browser_agent"]);
    expect(rows("delegation_tab_reader_demoted")).toEqual([
      expect.objectContaining({
        requestedAgents: ["vision_browser_analyst", "browser_agent", "researcher", "document_intake"],
        queue: ["browser_agent", "researcher", "document_intake", "vision_browser_analyst"],
      }),
    ]);
  }, 30_000);

  it("keeps the tab reader first once the session's browser agent has opened a page, and on a turn with no verdict", async () => {
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute(RECOVERED_SITE_CALL, turnCtx("s-tab-recovered-driven", { swarmState: swarmDrivenBy("browser_agent") }));
    const noVerdict = turnCtx("s-tab-recovered-no-verdict");
    delete noVerdict.turnEvidence;
    await getTool("delegate_to_agent")!.execute(RECOVERED_SITE_CALL, noVerdict);

    expect(ran()).toEqual(["vision_browser_analyst", "vision_browser_analyst"]);
    expect(rows("delegation_tab_reader_demoted")).toEqual([]);
  }, 30_000);

  it("judges the queue's first agent when the named agent is unknown and the tab reader leads the fallbacks", async () => {
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ ...RECOVERED_SITE_CALL, agentName: "web_crawler", fallbackAgents: ["vision_browser_analyst", "browser_agent"] },
      turnCtx("s-tab-fallbacks-only"));

    expect(ran()).toEqual(["browser_agent"]);
  }, 30_000);

  it("keeps the step on an agent with a source of its own behind the tab reader: a mailbox, an upload", async () => {
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({
      agentName: "vision_browser_analyst", fallbackAgents: ["mail_agent"], task: "Die Rechnung von Nordlicht im Postfach suchen und den Betrag nennen.", deliverable: "answer",
    }, turnCtx("s-tab-mail"));
    await getTool("delegate_to_agent")!.execute({
      agentName: "vision_browser_analyst", fallbackAgents: ["document_intake"], task: "Das hochgeladene Foto uploads/aushang.jpg auslesen und die Öffnungszeiten nennen.", deliverable: "answer",
    }, turnCtx("s-tab-upload"));

    expect(ran()).toEqual(["mail_agent", "document_intake"]);
    expect(rows("delegation_tab_reader_demoted")).toEqual([
      expect.objectContaining({ requestedAgents: ["vision_browser_analyst", "mail_agent"], queue: ["mail_agent", "vision_browser_analyst"] }),
      expect.objectContaining({ requestedAgents: ["vision_browser_analyst", "document_intake"], queue: ["document_intake", "vision_browser_analyst"] }),
    ]);
    expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([]);
  }, 30_000);

  it("leaves a tab reader and a builder to the turn trigger: researcher while the session holds no facts, the builder once it does", async () => {
    agentsDeliver();
    const BUILD_CALL = { agentName: "vision_browser_analyst", fallbackAgents: ["web_coder"], task: "Eine Übersichtsseite mit den Angaben bauen.", deliverable: "file" };
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute(BUILD_CALL, turnCtx("s-tab-build-empty"));
    await (await import("../swarm/memory.js")).writeSharedFact("s-tab-build-facts", "founding_year", "1987 (impressum)");
    await getTool("delegate_to_agent")!.execute(BUILD_CALL, turnCtx("s-tab-build-facts"));

    expect(ran()).toEqual(["researcher", "web_coder"]);
    expect(rows("delegation_explicit_redirected_research_incapable")).toEqual([
      expect.objectContaining({ requestedAgents: ["web_coder", "vision_browser_analyst"], redirectedTo: "researcher", trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  // ── Routed delegations: no agent named, so the router's ranking picks it ──────────────────────

  /** The router's ranking for the live step (79dd29e0): the tab reader first, both gatherers right behind it. */
  const LIVE_SITE_RANKING = [
    { name: "vision_browser_analyst", score: 0.8555 },
    { name: "browser_agent", score: 0.8453 },
    { name: "researcher", score: 0.8099 },
  ];
  /** Stands in for the embedding router, which this file does not run: every pass returns `ranked`, minus the agents it excludes. */
  const routeAs = (ranked: ReadonlyArray<{ name: string; score: number }>) => vi.doMock("../tools/agent-routing.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../tools/agent-routing.js")>();
    return {
      ...actual,
      resolveAgentRouting: async (query: string, opts?: { minConfidence?: "high" | "medium" | "low"; excludeAgents?: string[] }) => ({
        query, minConfidence: opts?.minConfidence ?? "medium", mode: "hybrid" as const,
        results: ranked.filter((entry) => !(opts?.excludeAgents ?? []).includes(entry.name)).map((entry) => ({
          name: entry.name, description: `${entry.name} test agent`, model: "mock", confidence: "high" as const,
          score: entry.score, matchedTerms: [], capabilities: [], tags: [],
        })),
        weakCandidates: [], gated: false, trippedAgents: [], allLowConfidence: false, nearMisses: [],
      }),
    };
  });

  it("routes an English fetch-the-site task past the tab reader to browser_agent (the task's words arm the gate)", async () => {
    routeAs(LIVE_SITE_RANKING);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    const ctx = turnCtx("s-routed-en");
    delete ctx.turnEvidence;
    await getTool("delegate_to_agent")!.execute({ task: "Fetch http://www.nordlicht-werkzeuge.test/lager.html and find the stock figures on the website." }, ctx);

    expect(ran()).toEqual(["browser_agent"]);
  }, 30_000);

  /** The live 79dd29e0 step's shape: German, a URL to fetch, and an agent the catalog does not have. */
  const GERMAN_ROUTED_STEP = "Die URL http://www.nordlicht-werkzeuge.test/lager.html abrufen und den Lagerbestand aller Artikel zusammenzählen.";

  it("routes the live German step past the tab reader on a turn the judge flagged (79dd29e0)", async () => {
    routeAs(LIVE_SITE_RANKING);
    // web_crawler is not a configured agent: delegate_to_agent drops the name and the step is routed.
    const result = await executePlan("s-routed-de", plan(GERMAN_OBJECTIVE, [{ id: "s1", kind: "delegate", agent: "web_crawler", description: GERMAN_ROUTED_STEP }]), turnCtx("s-routed-de"));

    expect(result.success).toBe(true);
    expect(ran()).toEqual(["browser_agent"]);
    expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
      expect.objectContaining({ droppedAgents: ["vision_browser_analyst"], redirectedTo: null, trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("drops a routed builder for the next-ranked gatherer, and sends a step with no gatherer routed to researcher", async () => {
    const { getTool } = await import("../tools/registry.js");
    routeAs([{ name: "web_coder", score: 0.86 }, { name: "researcher", score: 0.81 }]);
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ task: GERMAN_STEP }, turnCtx("s-routed-builder"));
    vi.doUnmock("../tools/agent-routing.js");
    vi.resetModules();
    routeAs([{ name: "web_coder", score: 0.86 }, { name: "content_writer", score: 0.8 }]);
    const registry = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await registry.getTool("delegate_to_agent")!.execute({ task: GERMAN_STEP }, turnCtx("s-routed-writers"));

    expect(ran()).toEqual(["researcher", "researcher"]);
    expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
      expect.objectContaining({ droppedAgents: ["web_coder"], redirectedTo: null, trigger: "turn_evidence" }),
      expect.objectContaining({ droppedAgents: ["web_coder", "content_writer"], redirectedTo: "researcher", trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("does not count a browser agent that failed as having opened the tab for the next routing round", async () => {
    // The turn reached outside before this delegation, so the trigger stands down and only the tab
    // rule holds the router. browser_agent fails; its page did not load, so the tab is still not
    // this session's, and the next round must not hand the step to the tab reader.
    runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const failed = args.agentName === "browser_agent";
      return {
        output: failed ? "browser_agent: the page did not load." : `${args.agentName}: done`,
        stats: { ...statsFor(args), ...(failed ? { outcome: "failure" as const } : {}) },
      };
    });
    routeAs([{ name: "vision_browser_analyst", score: 0.8555 }, { name: "browser_agent", score: 0.8453 }]);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ task: GERMAN_ROUTED_STEP }, turnCtx("s-routed-driver-failed", { turnEvidence: { required: true, outsideEngaged: "researcher" } }));

    expect(ran()).toEqual(["browser_agent", "researcher"]);
  }, 30_000);

  it("holds a tab reader moved behind a browser agent that then failed: the tab still shows no page of the session's", async () => {
    runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const failed = args.agentName === "browser_agent";
      return {
        output: failed ? "browser_agent: the page did not load." : `${args.agentName}: done`,
        stats: { ...statsFor(args), ...(failed ? { outcome: "failure" as const } : {}) },
      };
    });
    routeAs(LIVE_SITE_RANKING);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ ...RECOVERED_SITE_CALL, fallbackAgents: ["browser_agent"] }, turnCtx("s-tab-demoted-driver-failed"));

    // Its queue spent, the delegation routes, and the router's tab reader is barred the same way.
    expect(ran()).toEqual(["browser_agent", "researcher"]);
    expect(rows("delegation_tab_reader_held")).toEqual([expect.objectContaining({ agentName: "vision_browser_analyst" })]);
  }, 30_000);

  it("runs a held tab reader once a sibling delegation's browser agent has opened a page", async () => {
    // A completed or partial attempt ends the delegation, so only a sibling of it (a parallel slice,
    // a graph node) can drive the browser before the loop reaches the held tab reader.
    const ctx = turnCtx("s-tab-held-sibling");
    runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (args.agentName !== "browser_agent") return { output: `${args.agentName}: done`, stats: statsFor(args) };
      ctx.swarmState!.tasks["task_sibling"] = swarmDrivenBy("browser_agent").tasks["task_prev"]!;
      return { output: "browser_agent: the page did not load.", stats: { ...statsFor(args), outcome: "failure" } };
    });
    routeAs(LIVE_SITE_RANKING);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ ...RECOVERED_SITE_CALL, fallbackAgents: ["browser_agent"] }, ctx);

    expect(ran()).toEqual(["browser_agent", "vision_browser_analyst"]);
    expect(rows("delegation_tab_reader_held")).toEqual([]);
  }, 30_000);

  it("routes a step that names a web address past an agent with a workspace source of its own, to one that reaches outside", async () => {
    // The live step's shape with data_analyst ranked between the tab reader and browser_agent: the
    // sum made it a match, but it reads files already collected and cannot open the page.
    routeAs([{ name: "vision_browser_analyst", score: 0.8555 }, { name: "data_analyst", score: 0.85 }, { name: "browser_agent", score: 0.8453 }]);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ task: GERMAN_ROUTED_STEP }, turnCtx("s-routed-data-url"));
    // The same ranking for a step about a file already in the workspace keeps data_analyst.
    await getTool("delegate_to_agent")!.execute({ task: "Die Tabelle lager.csv im Arbeitsbereich auswerten und den Lagerbestand zusammenzählen." }, turnCtx("s-routed-data-file"));

    expect(ran()).toEqual(["browser_agent", "data_analyst"]);
    expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
      expect.objectContaining({ droppedAgents: ["vision_browser_analyst", "data_analyst"], redirectedTo: null, trigger: "turn_evidence" }),
      expect.objectContaining({ droppedAgents: ["vision_browser_analyst"], redirectedTo: null, trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("keeps the gate armed for the delegation's later rounds once a routed gatherer fails", async () => {
    // browser_agent fails. Its dispatch claimed the turn's outside source, so a trigger decided
    // again on the next round would let the router hand the step to the tab reader.
    runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const failed = args.agentName === "browser_agent";
      return {
        output: failed ? "browser_agent: the page did not load." : `${args.agentName}: done`,
        stats: { ...statsFor(args), ...(failed ? { outcome: "failure" as const } : {}) },
      };
    });
    routeAs([{ name: "vision_browser_analyst", score: 0.8555 }, { name: "browser_agent", score: 0.8453 }]);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    const ctx = turnCtx("s-routed-retry");
    await getTool("delegate_to_agent")!.execute({ task: GERMAN_ROUTED_STEP }, ctx);

    expect(ran()).toEqual(["browser_agent", "researcher"]);
  }, 30_000);

  /** The deployed stack's step of 2026-11-11, which named no agent. */
  const COMFY_STEP = "Ermittle, welche Modelle aktuell auf dem ComfyUI-Server installiert sind. Liste sie nach Kategorie sortiert auf.";

  it("sends a step to research first when the router's pick cannot gather and nothing left reads the web", async () => {
    // Routed [image_creator, computer_use_agent, …]: the generator was dropped, and computer_use_agent
    // searched a desktop for a server's models. Here a writer stands in for the generator.
    routeAs([{ name: "content_writer", score: 0.84 }, { name: "computer_use_agent", score: 0.83 }]);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ task: COMFY_STEP }, turnCtx("s-routed-neighbour"));

    expect(ran()).toEqual(["researcher"]);
    expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
      expect.objectContaining({ droppedAgents: ["content_writer"], redirectedTo: "researcher", keptBehind: ["computer_use_agent"], trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("judges by the candidate that would take the step, not by one further down that reads the web", async () => {
    // The "which open image model is best" step: image_sourcer, which searches the web, ranked behind
    // swarm_maintainer, which answered from memory. A browser agent stands in for image_sourcer here.
    routeAs([{ name: "content_writer", score: 0.84 }, { name: "computer_use_agent", score: 0.83 }, { name: "browser_agent", score: 0.82 }]);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ task: "Ermittle das aktuell beste offene Bildmodell für ComfyUI und vergleiche die führenden Modelle." }, turnCtx("s-routed-next"));

    expect(ran()).toEqual(["researcher"]);
    expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
      expect.objectContaining({ redirectedTo: "researcher", keptBehind: ["computer_use_agent", "browser_agent"] }),
    ]);
  }, 30_000);

  it("keeps the neighbour behind research: it runs when research fails", async () => {
    runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const failed = args.agentName === "researcher";
      return {
        output: failed ? "researcher: nothing found." : `${args.agentName}: done`,
        stats: { ...statsFor(args), ...(failed ? { outcome: "failure" as const } : {}) },
      };
    });
    routeAs([{ name: "content_writer", score: 0.84 }, { name: "computer_use_agent", score: 0.83 }]);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ task: COMFY_STEP }, turnCtx("s-routed-neighbour-behind"));

    expect(ran()).toEqual(["researcher", "computer_use_agent"]);
  }, 30_000);

  it("leaves the step to what is left when the router put it first, or when something left reads the web", async () => {
    // A mailbox agent the router put first keeps a step whose writer was dropped behind it.
    routeAs([{ name: "mail_agent", score: 0.86 }, { name: "content_writer", score: 0.84 }]);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ task: "Die Rechnung von Nordlicht im Postfach suchen und den Betrag nennen." }, turnCtx("s-routed-mail-first"));
    vi.doUnmock("../tools/agent-routing.js");
    vi.resetModules();
    // A dropped top pick with a browser agent left, which reads the web itself: the ranking stands,
    // and a step about a workspace table stays with the agent that reads it.
    routeAs([{ name: "content_writer", score: 0.84 }, { name: "data_analyst", score: 0.83 }, { name: "browser_agent", score: 0.82 }]);
    const registry = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await registry.getTool("delegate_to_agent")!.execute({ task: "Die Tabelle lager.csv im Arbeitsbereich auswerten und den Lagerbestand zusammenzählen." }, turnCtx("s-routed-gatherer-left"));

    expect(ran()).toEqual(["mail_agent", "data_analyst"]);
    expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
      expect.objectContaining({ droppedAgents: ["content_writer"], redirectedTo: null }),
      expect.objectContaining({ droppedAgents: ["content_writer"], redirectedTo: null }),
    ]);
  }, 30_000);

  it("leaves the router's pick alone with no verdict, and for an agent with a source of its own", async () => {
    const { getTool } = await import("../tools/registry.js");
    routeAs(LIVE_SITE_RANKING);
    await import("../tools/sub-agent.js");
    const noVerdict = turnCtx("s-routed-no-verdict");
    delete noVerdict.turnEvidence;
    await getTool("delegate_to_agent")!.execute({ task: GERMAN_ROUTED_STEP }, noVerdict);
    vi.doUnmock("../tools/agent-routing.js");
    vi.resetModules();
    routeAs([{ name: "mail_agent", score: 0.86 }, { name: "researcher", score: 0.81 }]);
    const registry = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await registry.getTool("delegate_to_agent")!.execute({ task: "Die Rechnung von Nordlicht im Postfach suchen und den Betrag nennen." }, turnCtx("s-routed-mail"));

    expect(ran()).toEqual(["vision_browser_analyst", "mail_agent"]);
    expect(rows("delegation_routing_filtered_research_incapable")).toEqual([]);
  }, 30_000);

  it("keeps a routed tab reader off the step once the turn has gathered, or the session holds facts, while nothing has driven the browser", async () => {
    // The turn trigger stands down once the turn reached outside or the session holds facts. That
    // does not make the shared tab this session's: researcher reads with web_fetch.
    const { getTool } = await import("../tools/registry.js");
    routeAs(LIVE_SITE_RANKING);
    await import("../tools/sub-agent.js");
    await getTool("delegate_to_agent")!.execute({ task: GERMAN_ROUTED_STEP }, turnCtx("s-routed-engaged", { turnEvidence: { required: true, outsideEngaged: "researcher" } }));
    await (await import("../swarm/memory.js")).writeSharedFact("s-routed-facts", "lager_total", "596 (lager.html)");
    await getTool("delegate_to_agent")!.execute({ task: GERMAN_ROUTED_STEP }, turnCtx("s-routed-facts"));
    // Once browser_agent has run for the session, the tab shows its page and the tab reader may read it.
    await getTool("delegate_to_agent")!.execute({ task: GERMAN_ROUTED_STEP }, turnCtx("s-routed-driven", {
      turnEvidence: { required: true, outsideEngaged: "browser_agent" }, swarmState: swarmDrivenBy("browser_agent"),
    }));

    expect(ran()).toEqual(["browser_agent", "browser_agent", "vision_browser_analyst"]);
    expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
      expect.objectContaining({ droppedAgents: ["vision_browser_analyst"], redirectedTo: null, trigger: "turn_evidence" }),
      expect.objectContaining({ droppedAgents: ["vision_browser_analyst"], redirectedTo: null, trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("redirects one of two routed builder slices, not both: the first to decide claims the turn's gather", async () => {
    // Both slices route to web_coder. Each decides after its own awaits (routing, the fact read), and
    // the dispatch that used to claim the turn's outside source comes after more (lease, budget,
    // admission), so both decided first and both were sent to research: the build never ran.
    routeAs([{ name: "web_coder", score: 0.86 }, { name: "researcher", score: 0.81 }]);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("parallel_delegate")!.execute({ tasks: [
      { task: FRENCH_BUILD },
      { task: "Construire une deuxième page avec ces informations." },
    ] }, turnCtx("s-routed-pair"));

    expect(ran().sort()).toEqual(["researcher", "web_coder"]);
    expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
      expect.objectContaining({ droppedAgents: ["web_coder"], redirectedTo: null, trigger: "turn_evidence" }),
    ]);
  }, 30_000);

  it("leaves a routed builder slice alone when a sibling slice names its gatherer", async () => {
    routeAs([{ name: "web_coder", score: 0.86 }, { name: "researcher", score: 0.81 }]);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    await getTool("parallel_delegate")!.execute({ tasks: [
      { agentName: "researcher", task: "Die Website abrufen und die Angaben belegen." },
      { task: FRENCH_BUILD },
    ] }, turnCtx("s-routed-sibling"));

    expect(ran().sort()).toEqual(["researcher", "web_coder"]);
  }, 30_000);

  // ── A routed step scored under the threshold, and Step 1b's shortened ranking ────────────────

  /**
   * E2E core-build-site-company-facts: web_task_coordinator delegated the site step naming no
   * agent. The router ranked researcher first at 0.7213, under the deployment's 0.75, and the
   * shortened-query retry ranked five agents within 0.007 of each other and ran evidence_analyst,
   * which cannot open a page, without any of the gates the full ranking passes.
   */
  describe("with the deployment's skillMatchThreshold", () => {
    /**
     * As workspace/agents gives them: evidence_analyst's tools and taxonomy, calendar_agent's, and
     * researcher's tools, which include write_file, so a step asking for a file does not filter it out.
     */
    const DEPLOYED = {
      researcher: {
        tools: ["web_search", "web_fetch", "web_table", "url_inspect", "list_knowledge_bases", "search_knowledge_base", "read_shared_facts", "share_finding", "read_file", "write_file", "edit_file", "research_note", "research_notes_read", "research_notes_summary", "research_notes_clear", "graph_upsert_entity", "graph_relate", "graph_query", "graph_find_paths"],
        routingGenerated: label("GATHER", "external_network", "url"),
      },
      evidence_analyst: {
        tools: ["read_shared_facts", "read_file", "list_files", "extract_file_content", "analyze_image", "json_query", "regex_test", "datetime_arithmetic", "url_inspect", "hash_compute", "share_finding", "write_file", "edit_file"],
        routingGenerated: label("GATHER", "workspace", "text"),
      },
      calendar_agent: {
        tools: ["mail_list_accounts", "calendar_list_calendars", "calendar_list_events", "calendar_create_event", "calendar_update_event", "calendar_delete_event", "contacts_list_address_books", "contacts_search", "contacts_create", "contacts_update", "contacts_delete", "extract_calendar", "generate_ics", "read_file", "list_files", "datetime_arithmetic", "read_shared_facts", "share_finding"],
        routingGenerated: label("ACT", "user_channel", "live_system"),
      },
      prompt_optimizer: {
        tools: ["read_file", "list_files", "read_shared_facts", "share_finding", "write_file", "edit_file"],
        routingGenerated: label("PRODUCE", "workspace", "text"),
      },
      api_integrator: {
        tools: ["http_request", "web_search", "web_fetch", "url_inspect", "read_file", "write_file", "edit_file", "list_files", "json_query", "regex_test", "read_shared_facts", "share_finding"],
        routingGenerated: label("GATHER", "external_network", "url"),
      },
    };

    const configure = async (agents: Record<string, object> = {}, more: object = {}) => {
      const subAgents = Object.fromEntries(Object.entries({ ...AGENTS, ...DEPLOYED, ...agents }).map(([name, cfg]) => [name, {
        description: `${name} test agent`, systemPrompt: "Test.", maxIterations: 4, ...cfg,
      }]));
      writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({
        workspacePath: tempDir, subAgents, agents: { ephemeralGeneration: { skillMatchThreshold: 0.75 } }, ...more,
      }), "utf8");
      (await import("../config/loader.js")).resetConfigForTests();
    };
    beforeEach(() => configure());

    /** The nested step, verbatim in its opening: German, so the task's words arm nothing. */
    const NESTED_SITE_STEP = "Rufe die Website http://www.nordlicht-werkzeuge.test/ auf und suche nach dem Gründungsjahr und der Mitarbeiterzahl der Nordlicht Werkzeuge GmbH.";
    /** The shortened route's ranking, in the order the router returned it: none of these agents opens a page. */
    const SHORTENED_RANKING = [
      { name: "evidence_analyst", score: 0.7561 },
      { name: "data_analyst", score: 0.7568 },
      { name: "calendar_agent", score: 0.7507 },
    ];
    /** Stands in for the embedding router: `full` for a delegation's own task, `other` for any other query (the shortened one). */
    const routeByQuery = (tasks: readonly string[], full: ReadonlyArray<{ name: string; score: number }>, other: ReadonlyArray<{ name: string; score: number }>) =>
      vi.doMock("../tools/agent-routing.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../tools/agent-routing.js")>();
        return {
          ...actual,
          resolveAgentRouting: async (query: string, opts?: { minConfidence?: "high" | "medium" | "low"; excludeAgents?: string[] }) => ({
            query, minConfidence: opts?.minConfidence ?? "medium", mode: "hybrid" as const,
            results: (tasks.includes(query) ? full : other).filter((entry) => !(opts?.excludeAgents ?? []).includes(entry.name)).map((entry) => ({
              name: entry.name, description: `${entry.name} test agent`, model: "mock", confidence: "high" as const,
              score: entry.score, matchedTerms: [], capabilities: [], tags: [],
            })),
            weakCandidates: [], gated: false, trippedAgents: [], allLowConfidence: false, nearMisses: [],
          }),
        };
      });
    /** A delegation web_task_coordinator makes from its own run: a nested session, no verdict of its own. */
    const specialistCtx = (id: string): ToolContext => {
      const ctx = turnCtx(`sub:${id}:web_task_coordinator:a1b2c3`, { currentAgentName: "web_task_coordinator" });
      delete ctx.turnEvidence;
      return ctx;
    };
    const delegate = async (args: Record<string, unknown>, ctx: ToolContext) => {
      const { getTool } = await import("../tools/registry.js");
      await import("../tools/sub-agent.js");
      return getTool("delegate_to_agent")!.execute(args, ctx);
    };
    const REACHES_COMPUTERS = { computer_use_agent: { ...AGENTS.computer_use_agent, tools: ["computer_run_command"] } };
    /** These computers and no others are linked, in a list of the test's own. */
    const linked = async (...names: string[]) => {
      const store = await import("../agent/linked-computers/store.js");
      store._setLinkedComputersPathForTests(join(tempDir, `linked-${names.join("-")}.json`));
      for (const name of names) store.redeemLinkCode({ code: (store.issueLinkCode(undefined) as { code: string }).code, name, platform: "linux" });
    };

    it("keeps the router's top pick under the threshold when it opens pages itself and the step names a web address", async () => {
      routeByQuery([NESTED_SITE_STEP], [{ name: "researcher", score: 0.7213 }], SHORTENED_RANKING);
      const result = await delegate({ task: NESTED_SITE_STEP, deliverable: "answer" }, specialistCtx("s-nested-site"));

      expect(result.success).toBe(true);
      expect(ran()).toEqual(["researcher"]);
      expect(rows("delegation_routing_shortened_recovered")).toEqual([]);
    }, 30_000);

    it("keeps it behind a runner-up too, when it leads by the margin", async () => {
      routeByQuery([NESTED_SITE_STEP], [{ name: "researcher", score: 0.7213 }, { name: "data_analyst", score: 0.66 }], SHORTENED_RANKING);
      await delegate({ task: NESTED_SITE_STEP, deliverable: "answer" }, specialistCtx("s-nested-site-lead"));

      expect(ran()).toEqual(["researcher"]);
      expect(rows("delegation_routing_shortened_recovered")).toEqual([]);
    }, 30_000);

    it("still recovers through the shortened query for the same ranking when the step names no web address", async () => {
      const step = "Rufe die Website der Nordlicht Werkzeuge GmbH auf und suche nach dem Gründungsjahr und der Mitarbeiterzahl.";
      routeByQuery([step], [{ name: "researcher", score: 0.7213 }], SHORTENED_RANKING);
      await delegate({ task: step, deliverable: "answer" }, specialistCtx("s-nested-no-url"));

      expect(ran()).toEqual(["evidence_analyst"]);
      expect(rows("delegation_routing_shortened_recovered")).toEqual([expect.objectContaining({ agent: "evidence_analyst" })]);
    }, 30_000);

    it.each(["configured", "linked"])("gives the step to the whole task's own first pick once it clears the floor in the shortened ranking too: a %s computer", async (how) => {
      // Live check of 2026-12-30: computer_use_agent alone, at 0.7489; shortened, another agent stood before it.
      const step = "Auf dem Rechner werkstatt ist ein Editor offen. Schreibe dort unter den Text eine neue Zeile und speichere die Datei mit Strg+S.";
      const typed = (args: SubAgentRunOptions): SubAgentRunResult => ({ output: "The line stands there, the file is saved.", stats: { ...statsFor(args), toolNames: ["computer_click", "vscode_run_terminal_command"] }, workedElsewhere: true });
      runner.mockImplementation(async (args: SubAgentRunOptions) => typed(args));
      routeByQuery([step], [{ name: "computer_use_agent", score: 0.7489 }], [{ name: "web_coder", score: 0.8608 }, { name: "computer_use_agent", score: 0.8667 }]);
      await configure({}, { computerUse: { enabled: true, nodes: how === "configured" ? { Werkstatt: { adapter: "remote_vnc", host: "192.0.2.10", port: 5900, protocol: "vnc" } } : {} } });
      await linked(...(how === "linked" ? ["werkstatt"] : []));
      await delegate({ task: step }, specialistCtx("s-nested-editor"));
      expect(ran()).toEqual(["computer_use_agent"]);
      expect(rows("delegation_routing_shortened_recovered")).toEqual([expect.objectContaining({ agent: "computer_use_agent", score: 0.867 })]);
    }, 30_000);

    // "Look up", "installed", "software": research by its words. 6 of 13 such plans went to the web researcher, which
    // knows nothing of what is on that computer.
    it.each([
      // Named for it, it is meant for one of these computers, whatever the task calls it.
      ["a plan names computer_use_agent for it", { agentName: "computer_use_agent" }, "computer_use_agent"],
      ["the router ranks that agent first", {}, "researcher"],
    ])("leaves a look-up on a linked computer to the agent that reaches it, where %s", async (_, named, whereAnotherIsLinked) => {
      const step = "Look up which software is installed on the user's computer 'werkstatt' and list it.";
      const ranking = [{ name: "computer_use_agent", score: 0.88 }, { name: "researcher", score: 0.81 }];
      routeByQuery([step], ranking, ranking);
      await configure({ ...REACHES_COMPUTERS, shell_agent: { ...AGENTS.web_coder, tools: ["computer_run_command"] } }, { computerUse: { enabled: true } });
      await linked();
      await delegate({ task: step, deliverable: "answer", ...named }, specialistCtx("s-look-up-nowhere"));
      await linked("laptop");
      await delegate({ task: step, deliverable: "answer", ...named }, specialistCtx("s-look-up-another"));
      await linked("werkstatt");
      await delegate({ task: step, deliverable: "answer", ...named }, specialistCtx("s-look-up-there"));
      // Nor to one that was named for it and cannot reach that computer.
      await delegate({ task: step, deliverable: "answer", agentName: "web_coder" }, specialistCtx("s-look-up-out-of-reach"));
      await delegate({ task: step, deliverable: "answer", agentName: "shell_agent" }, specialistCtx("s-look-up-shell"));
      expect(ran()).toEqual(["researcher", whereAnotherIsLinked, "computer_use_agent", "researcher", "shell_agent"]);
    }, 30_000);

    // A computer can be called "Laptop", and then a search for one on the web names it. The look-up that means the computer
    // went to an agent made for it as soon as the ranking stayed under the floor, and that one cannot reach it.
    const ON_THE_WEB = "Look up current prices and sources for the best laptop under 1000 euros.";
    const ON_THE_COMPUTER = "Look up which software is installed on the user's computer 'laptop'.";
    const inOrder = (scores: Record<string, number>) => Object.entries(scores).map(([name, score]) => ({ name, score }));
    // What each query ranks, in the router's order, which is not that of the scores. The first and the third are scores of the live router.
    it.each<[string, string, { full: Record<string, number>; shortened?: Record<string, number> }, string]>([
      ["a web search, the computer's agent a hair ahead", ON_THE_WEB, { full: { computer_use_agent: 0.839, researcher: 0.828 } }, "researcher"],
      ["a web search, both under the floor", ON_THE_WEB, { full: { computer_use_agent: 0.745, researcher: 0.742 } }, "researcher"],
      ["a look-up there, clearly ahead", ON_THE_COMPUTER, { full: { computer_use_agent: 0.772, researcher: 0.737 } }, "computer_use_agent"],
      ["a look-up there, whose agent the router ranks second whatever its score", ON_THE_COMPUTER, { full: { researcher: 0.737, computer_use_agent: 0.772 } }, "researcher"],
      ["a web search, clearly ahead of the first that can research and not of the second", ON_THE_WEB, { full: { computer_use_agent: 0.8, researcher: 0.74, browser_agent: 0.79 } }, "researcher"],
      ["a look-up there, clearly ahead under the floor", ON_THE_COMPUTER, { full: { computer_use_agent: 0.7489, researcher: 0.69 } }, "computer_use_agent"],
      ["a look-up there, alone under the floor", ON_THE_COMPUTER, { full: { computer_use_agent: 0.7489 } }, "computer_use_agent"],
      ["a look-up there, alone under the floor for the shortened query only", ON_THE_COMPUTER, { full: {}, shortened: { computer_use_agent: 0.7489 } }, "computer_use_agent"],
    ])("tells what is on a linked computer from what is on the web by a clear lead: %s", async (_, step, { full, shortened = {} }, expected) => {
      routeByQuery([step], inOrder(full), inOrder(shortened));
      await configure(REACHES_COMPUTERS, { computerUse: { enabled: true } });
      await linked("laptop");
      await delegate({ task: step, deliverable: "answer" }, specialistCtx("s-look-up-lead"));
      expect(ran()).toEqual([expected]);
      // Taken at once, not only because no agent could be built in its place.
      expect(rows("delegation_routing_under_threshold_run")).toEqual([]);
    }, 30_000);

    // Whoever failed, or has had its two calls of the turn, is ranked no more. Without its score the computer's agent led: the
    // live router's scores for a search for a graphics driver.
    it("does not take a web search to the person's computer once the researcher is out", async () => {
      const ranking = inOrder({ computer_use_agent: 0.839, researcher: 0.828, browser_agent: 0.796 });
      routeByQuery([ON_THE_WEB], ranking, ranking);
      await configure(REACHES_COMPUTERS, { computerUse: { enabled: true } });
      await linked("laptop");
      runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => args.agentName === "researcher"
        ? { output: "", stats: { ...statsFor(args), terminalState: "error", outcome: "failure" } }
        : { output: `${args.agentName}: done`, stats: statsFor(args) });
      await delegate({ task: ON_THE_WEB, deliverable: "answer" }, specialistCtx("s-researcher-failed"));
      expect(ran()).toEqual(["researcher", "browser_agent"]);

      runner.mockReset();
      runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({ output: `${args.agentName}: done`, stats: statsFor(args) }));
      const ctx = specialistCtx("s-researcher-had-its-share");
      for (const which of ["Dell", "Lenovo", "Framework"]) await delegate({ task: `${ON_THE_WEB} Only ${which}.`, deliverable: "answer" }, ctx);
      expect(ran()).toEqual(["researcher", "researcher", "browser_agent"]);
    }, 30_000);

    it.each<[string, Record<string, object>, string[]]>([
      ["no machine is called so", { kasse: { adapter: "remote_vnc", host: "192.0.2.10", port: 5900, protocol: "vnc" } }, []],
      ["the only one called so is the sandbox", { rechner: { adapter: "remote_vnc", host: "sandbox", port: 5901, protocol: "vnc", sandbox: true } }, []],
      ["a machine's name is only a part of a word", { nas: { adapter: "remote_vnc", host: "192.0.2.10", port: 5900, protocol: "vnc" } }, []],
      ["a computer is linked that it does not name", {}, ["werkstatt"]],
    ])("gives no step that asks for a file to an agent that makes one only on another machine where %s", async (_, nodes, names) => {
      const step = "Erstelle aus den Angaben eine Seite über Ananas, die auf jedem Rechner gut aussieht, und speichere die Datei.";
      const ranking = [{ name: "computer_use_agent", score: 0.88 }, { name: "web_coder", score: 0.81 }];
      routeByQuery([step], ranking, ranking);
      await configure({}, { computerUse: { enabled: true, nodes } });
      await linked(...names);
      await delegate({ task: step, deliverable: "file" }, specialistCtx("s-nested-page"));
      expect(ran()[0]).toBe("web_coder");
    }, 30_000);

    // The first pick keeps its place only where it stood clearly ahead, and never against the gates.
    it.each([
      ["a deck from a page: the page reader makes none", "Erstelle eine Präsentation über die Nordlicht Werkzeuge GmbH anhand von http://www.nordlicht-werkzeuge.test/.", undefined,
        [{ name: "researcher", score: 0.7213 }], [{ name: "content_writer", score: 0.7961 }, { name: "researcher", score: 0.7513 }], "content_writer"],
      ["an event for the calendar: the reader led by a hair", "Add the event announced at https://www.nordlicht-werkzeuge.test/termine.html to my calendar.", "answer",
        [{ name: "researcher", score: 0.7213 }, { name: "calendar_agent", score: 0.7195 }], [{ name: "calendar_agent", score: 0.7961 }, { name: "researcher", score: 0.7513 }], "calendar_agent"],
      ["a Word document: the reviewer cannot make one", "Erstelle ein Word-Dokument (.docx) mit der Sicherheitsunterweisung für die Werkstatt der Nordlicht Werkzeuge GmbH.", "file",
        [{ name: "policy_compliance_reviewer", score: 0.7431 }], [{ name: "policy_compliance_reviewer", score: 0.7607 }, { name: "content_writer", score: 0.7554 }], "content_writer"],
    ])("does not keep the whole task's first pick for %s", async (_, step, deliverable, full, shortened, expected) => {
      await configure({
        policy_compliance_reviewer: { tools: ["read_file", "list_files", "read_shared_facts", "share_finding", "write_file", "edit_file"], routingGenerated: label("VERIFY", "workspace", "text") },
        content_writer: { ...AGENTS.content_writer, tools: [...AGENTS.content_writer.tools, "generate_docx", "generate_pptx"] },
      });
      routeByQuery([step], full, shortened);
      await delegate({ task: step, ...(deliverable ? { deliverable } : {}) }, specialistCtx("s-nested-first-pick"));
      expect(ran()[0]).toBe(expected);
    }, 30_000);

    it("leaves it to the shortened ranking's first when the pick stays under the floor there as well", async () => {
      const step = "Auf dem Rechner werkstatt ist ein Editor offen. Lies vor, was darin steht, und wie die Datei heißt.";
      routeByQuery([step], [{ name: "computer_use_agent", score: 0.7489 }], [{ name: "evidence_analyst", score: 0.7561 }, { name: "computer_use_agent", score: 0.7311 }]);
      await delegate({ task: step, deliverable: "answer" }, specialistCtx("s-nested-editor-low"));
      expect(ran()).toEqual(["evidence_analyst"]);
    }, 30_000);

    it("does not keep a builder at the top for naming a web address, nor reach past it for a gatherer", async () => {
      const step = "Baue eine Landingpage für die Nordlicht Werkzeuge GmbH, die auf http://www.nordlicht-werkzeuge.test/ verlinkt.";
      routeByQuery([step], [{ name: "web_coder", score: 0.7213 }, { name: "researcher", score: 0.71 }], [{ name: "web_coder", score: 0.7561 }, { name: "content_writer", score: 0.7507 }]);
      await delegate({ task: step }, specialistCtx("s-nested-build"));

      expect(ran()).toEqual(["web_coder"]);
      expect(rows("delegation_routing_shortened_recovered")).toEqual([expect.objectContaining({ agent: "web_coder" })]);
    }, 30_000);

    it("does not keep the gatherer for a step that asks for a file, even alone at the top", async () => {
      // Undeclared, so the verb test decides; researcher holds write_file and passes the routing filter.
      const step = "Erstelle eine Präsentation über die Nordlicht Werkzeuge GmbH anhand von http://www.nordlicht-werkzeuge.test/.";
      routeByQuery([step], [{ name: "researcher", score: 0.7213 }], [{ name: "content_writer", score: 0.7561 }]);
      await delegate({ task: step }, specialistCtx("s-nested-deck"));

      expect(ran()).toEqual(["content_writer"]);
      expect(rows("delegation_routing_shortened_recovered")).toEqual([expect.objectContaining({ agent: "content_writer" })]);
    }, 30_000);

    it("does not keep the gatherer when it leads the next candidate by less than the margin", async () => {
      // Declared "answer" — the event goes into the calendar, not into a workspace file — so the
      // deliverable does not exempt it; the ranking does.
      const step = "Add the event announced at https://www.nordlicht-werkzeuge.test/termine.html to my calendar.";
      routeByQuery([step], [{ name: "researcher", score: 0.7213 }, { name: "calendar_agent", score: 0.7195 }], [{ name: "calendar_agent", score: 0.7561 }]);
      await delegate({ task: step, deliverable: "answer" }, specialistCtx("s-nested-calendar"));

      expect(ran()).toEqual(["calendar_agent"]);
      expect(rows("delegation_routing_shortened_recovered")).toEqual([expect.objectContaining({ agent: "calendar_agent" })]);
    }, 30_000);

    it("holds the shortened ranking to the turn trigger: a step naming a web address goes to the research fallback", async () => {
      routeByQuery([NESTED_SITE_STEP], [], [{ name: "evidence_analyst", score: 0.7561 }, { name: "calendar_agent", score: 0.7507 }]);
      await delegate({ task: NESTED_SITE_STEP, deliverable: "answer" }, turnCtx("s-short-flagged"));

      // evidence_analyst works only from what it is handed; calendar_agent reaches the user's own
      // channels, not the page.
      expect(ran()).toEqual(["researcher"]);
      expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
        expect.objectContaining({ droppedAgents: ["evidence_analyst", "calendar_agent"], redirectedTo: "researcher", trigger: "turn_evidence", shortenedQuery: expect.any(String) }),
      ]);
      expect(rows("delegation_routing_shortened_recovered")).toEqual([]);
    }, 30_000);

    it("leaves the step to an agent that passed the trigger when no research agent may take it", async () => {
      // The web-address rule leaves no candidate and this turn may dispatch no fallback, so the step
      // stays with the candidates the trigger kept: data_analyst, never the dropped evidence_analyst.
      routeByQuery([NESTED_SITE_STEP], [], [{ name: "evidence_analyst", score: 0.7561 }, { name: "data_analyst", score: 0.7568 }]);
      await delegate({ task: NESTED_SITE_STEP, deliverable: "answer" }, turnCtx("s-short-no-fallback", { allowedAgents: ["evidence_analyst", "data_analyst"] }));

      expect(ran()).toEqual(["data_analyst"]);
      expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
        expect.objectContaining({ droppedAgents: ["evidence_analyst"], redirectedTo: null, trigger: "turn_evidence", shortenedQuery: expect.any(String) }),
      ]);
    }, 30_000);

    it("keeps a step naming a web address on the mailbox agent the full ranking puts first", async () => {
      // German, so the task's words arm nothing; the turn trigger does. The full ranking read the
      // whole step, and the mailbox agent reaches a source of its own outside the workspace.
      const step = "Suche in meinem Postfach die Mail mit dem Link https://www.nordlicht-werkzeuge.test/rechnung und nenne den Betrag.";
      routeByQuery([step], [{ name: "mail_agent", score: 0.86 }, { name: "researcher", score: 0.81 }], []);
      await delegate({ task: step, deliverable: "answer" }, turnCtx("s-mail-url"));

      expect(ran()).toEqual(["mail_agent"]);
      expect(rows("delegation_routing_filtered_research_incapable")).toEqual([]);
    }, 30_000);

    it("redirects one of two builder slices the shortened route recovers, not both", async () => {
      // The full route offers nothing, so both slices reach Step 1b, and each awaits its shortened
      // route before its gates decide.
      const second = "Construire une deuxième page avec ces informations.";
      routeByQuery([FRENCH_BUILD, second], [], [{ name: "web_coder", score: 0.8 }]);
      const { getTool } = await import("../tools/registry.js");
      await import("../tools/sub-agent.js");
      await getTool("parallel_delegate")!.execute({ tasks: [{ task: FRENCH_BUILD }, { task: second }] }, turnCtx("s-short-pair"));

      expect(ran().sort()).toEqual(["researcher", "web_coder"]);
      expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
        expect.objectContaining({ droppedAgents: ["web_coder"], redirectedTo: "researcher", trigger: "turn_evidence" }),
      ]);
    }, 30_000);

    // ── A coordinator's own German research step: the research gate reads the task in English ────
    //
    // Session eb4f5863: mission_coordinator delegated two German research steps naming no agent, on a
    // nested session with no verdict of its own. The full route ranked nothing; the shortened query
    // sent one step to prompt_optimizer (0.788), which cannot open a page, and ranked researcher
    // first for the other at 0.748, under the 0.75 floor, so an architect-built agent ran instead.

    /** Invented in the live steps' shape: a German research ask, the products and prices it wants. */
    const GERMAN_RESEARCH_STEP = "Recherchiere alle verfügbaren Nachrüst-Optionen für die Lüftungsanlage Nordlicht AX-200 und nenne für jede Option Hersteller, konkreten Produkttyp und Preis.";
    const ENGLISH_RESEARCH_STEP = "Research all available retrofit options for the Nordlicht AX-200 ventilation unit and name the manufacturer, specific product type and price for each option.";
    /** A step that asks for nothing outside: its English carries no research shape. */
    const GERMAN_REWRITE_STEP = "Formuliere den folgenden Systemprompt für den Nordlicht-Assistenten kürzer und klarer, ohne seine Regeln zu ändern.";
    const ENGLISH_REWRITE_STEP = "Rewrite the following system prompt for the Nordlicht assistant shorter and clearer without changing its rules.";
    /** Stands in for the translation tier, which this file does not run. */
    const englishAs = (renderings: Record<string, string>) => vi.doMock("../agent/routing-english.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../agent/routing-english.js")>();
      return {
        ...actual,
        primeRoutingEnglish: () => undefined,
        routingEnglish: async (text: string) => {
          const english = renderings[text.trim()];
          return english
            ? { text: english, translated: true, outcome: "translated" as const, language: "de" }
            : { text: text.trim(), translated: false, outcome: "english" as const, language: "en" };
        },
      };
    });

    it("sends a German research step the shortened route gives to a page-less agent to research instead", async () => {
      englishAs({ [GERMAN_RESEARCH_STEP]: ENGLISH_RESEARCH_STEP });
      routeByQuery([GERMAN_RESEARCH_STEP], [], [{ name: "prompt_optimizer", score: 0.788 }]);
      await delegate({ task: GERMAN_RESEARCH_STEP, deliverable: "answer" }, specialistCtx("s-de-research-short"));

      expect(ran()).toEqual(["researcher"]);
      expect(rows("delegation_routing_filtered_research_incapable")).toEqual([
        expect.objectContaining({ droppedAgents: ["prompt_optimizer"], shortenedQuery: expect.any(String) }),
      ]);
      expect(rows("delegation_routing_shortened_recovered")).toEqual([]);
    }, 30_000);

    it("keeps the same step on the page-less agent when nothing reads it in English (the case above discriminates)", async () => {
      // No rendering: the gate reads the German words only, as it did before.
      englishAs({});
      routeByQuery([GERMAN_RESEARCH_STEP], [], [{ name: "prompt_optimizer", score: 0.788 }]);
      await delegate({ task: GERMAN_RESEARCH_STEP, deliverable: "answer" }, specialistCtx("s-de-research-raw"));

      expect(ran()).toEqual(["prompt_optimizer"]);
    }, 30_000);

    it("runs the shortened route's research-capable top pick under the floor, not an architect-built agent", async () => {
      englishAs({ [GERMAN_RESEARCH_STEP]: ENGLISH_RESEARCH_STEP });
      routeByQuery([GERMAN_RESEARCH_STEP], [], [{ name: "researcher", score: 0.748 }, { name: "api_integrator", score: 0.7394 }]);
      await delegate({ task: GERMAN_RESEARCH_STEP, deliverable: "answer" }, specialistCtx("s-de-research-floor"));

      expect(ran()).toEqual(["researcher"]);
      expect(rows("delegation_routing_shortened_recovered")).toEqual([
        expect.objectContaining({ agent: "researcher", researchGate: true }),
      ]);
      expect(rows("architect_fallback_started")).toEqual([]);
    }, 30_000);

    it("runs the full route's research-capable top pick under the floor before any shortened query", async () => {
      englishAs({ [GERMAN_RESEARCH_STEP]: ENGLISH_RESEARCH_STEP });
      routeByQuery([GERMAN_RESEARCH_STEP], [{ name: "researcher", score: 0.70 }], [{ name: "prompt_optimizer", score: 0.788 }]);
      await delegate({ task: GERMAN_RESEARCH_STEP, deliverable: "answer" }, specialistCtx("s-de-research-full"));

      expect(ran()).toEqual(["researcher"]);
      // Step 1 took it: the shortened route never ran, so it neither recovered a pick nor had one
      // filtered. (Reading the German words only, Step 1 passed researcher by and the shortened
      // route's gate reached researcher again through the fallback, leaving that row.)
      expect(rows("delegation_routing_shortened_recovered")).toEqual([]);
      expect(rows("delegation_routing_filtered_research_incapable")).toEqual([]);
    }, 30_000);

    it("leaves a German step that asks for nothing outside to the ranking", async () => {
      englishAs({ [GERMAN_REWRITE_STEP]: ENGLISH_REWRITE_STEP });
      routeByQuery([GERMAN_REWRITE_STEP], [], [{ name: "prompt_optimizer", score: 0.788 }]);
      await delegate({ task: GERMAN_REWRITE_STEP, deliverable: "answer" }, specialistCtx("s-de-rewrite"));

      expect(ran()).toEqual(["prompt_optimizer"]);
      expect(rows("delegation_routing_filtered_research_incapable")).toEqual([]);
    }, 30_000);
  });
});

describe("capability predicates behind the turn trigger", () => {
  it("counts an agent as driving the shared browser only for a browser tool that opens or acts on a page", async () => {
    const { agentCfgDrivesSharedBrowser } = await import("../tools/agent-routing.js");
    expect(agentCfgDrivesSharedBrowser(AGENTS.browser_agent)).toBe(true);
    expect(agentCfgDrivesSharedBrowser({ tools: ["mcp__playwright__browser_navigate"] })).toBe(true);
    expect(agentCfgDrivesSharedBrowser(AGENTS.vision_browser_analyst)).toBe(false);
    expect(agentCfgDrivesSharedBrowser({ tools: ["mcp__playwright__browser_snapshot", "mcp__playwright__browser_take_screenshot"] })).toBe(false);
    expect(agentCfgDrivesSharedBrowser(AGENTS.researcher)).toBe(false);
    // Inheriting the full set says nothing about whether it opened a page.
    expect(agentCfgDrivesSharedBrowser({})).toBe(false);
    expect(agentCfgDrivesSharedBrowser(undefined)).toBe(false);
  });

  it("reads reach from the routing taxonomy and never classifies what it cannot read", async () => {
    const { agentCfgReachesOutsideWorkspace, agentCfgWorksOnlyFromHandedText } = await import("../tools/agent-routing.js");
    expect(agentCfgWorksOnlyFromHandedText(AGENTS.web_coder as never)).toBe(true);
    expect(agentCfgWorksOnlyFromHandedText(AGENTS.content_writer as never)).toBe(true);
    expect(agentCfgReachesOutsideWorkspace(AGENTS.mail_agent as never)).toBe(true);
    expect(agentCfgWorksOnlyFromHandedText(AGENTS.mail_agent as never)).toBe(false);
    expect(agentCfgReachesOutsideWorkspace(AGENTS.code_analyst as never)).toBe(false);
    expect(agentCfgWorksOnlyFromHandedText(AGENTS.code_analyst as never)).toBe(false);
    expect(agentCfgReachesOutsideWorkspace(AGENTS.researcher as never)).toBe(true);
    // The tab reader: a browser surface, and nothing that opens a page.
    expect(agentCfgReachesOutsideWorkspace(AGENTS.vision_browser_analyst as never)).toBe(false);
    expect(agentCfgWorksOnlyFromHandedText(AGENTS.vision_browser_analyst as never)).toBe(true);
    expect(agentCfgReachesOutsideWorkspace(AGENTS.browser_agent as never)).toBe(true);
    expect(agentCfgWorksOnlyFromHandedText(AGENTS.browser_agent as never)).toBe(false);
    // A browser surface beside an outside source of its own still reaches out.
    expect(agentCfgReachesOutsideWorkspace({ ...AGENTS.vision_browser_analyst, routingGenerated: { ...label("GATHER", "browser", "image"), surface: ["browser", "user_channel"] } } as never)).toBe(true);
    // No taxonomy, no tool list, or no config at all: treated as reaching out — never redirected.
    expect(agentCfgReachesOutsideWorkspace({ tools: ["write_file"] })).toBe(true);
    expect(agentCfgReachesOutsideWorkspace({})).toBe(true);
    expect(agentCfgReachesOutsideWorkspace(undefined)).toBe(true);
    // A promoted agent is read raw, without the schema's defaults: a routing block with no surface.
    const rawPromoted = { tools: ["write_file"], routing: { mode: "PRODUCE", domain: ["software"], riskTier: "read_only", executionShape: "single_agent" } };
    expect(agentCfgReachesOutsideWorkspace(rawPromoted as never)).toBe(true);
    expect(agentCfgWorksOnlyFromHandedText(rawPromoted as never)).toBe(false);
  });

  it("picks one gather point per batch, and none when a member can reach outside", async () => {
    const { evidenceGatherPoint } = await import("../tools/agent-routing.js");
    // An unknown name reads back undefined, which is the case the last assertion pins.
    const lookup = (name: string) => AGENTS[name as keyof typeof AGENTS] as never;
    expect(evidenceGatherPoint(["web_coder"], lookup)).toBe(0);
    expect(evidenceGatherPoint(["web_coder", "content_writer"], lookup)).toBe(0);
    expect(evidenceGatherPoint(["code_analyst", "web_coder"], lookup)).toBe(1);
    expect(evidenceGatherPoint(["researcher", "web_coder"], lookup)).toBe(-1);
    expect(evidenceGatherPoint(["mail_agent", "web_coder"], lookup)).toBe(-1);
    expect(evidenceGatherPoint(["vision_browser_analyst"], lookup)).toBe(0);
    expect(evidenceGatherPoint(["browser_agent", "vision_browser_analyst"], lookup)).toBe(-1);
    expect(evidenceGatherPoint([undefined, "web_coder"], lookup)).toBe(-1); // routed step: routing decides
    expect(evidenceGatherPoint(["web_researcher"], lookup)).toBe(-1); // unknown name: routing decides
  });

  it("hands the verdict only to the orchestrator's own turn", async () => {
    const { turnEvidenceRequirement } = await import("../agent/turn-setup.js");
    expect(turnEvidenceRequirement({ upfrontSourceSensitive: true, channel: "eval", workflowDepth: 0 })).toEqual({ required: true });
    expect(turnEvidenceRequirement({ upfrontSourceSensitive: false, channel: "eval", workflowDepth: 0 })).toBeUndefined();
    expect(turnEvidenceRequirement({ upfrontSourceSensitive: true, channel: "workflow", workflowDepth: 0 })).toBeUndefined();
    // A queued scene or job (the scene worker's own turn, scheduled tasks included): no workflow
    // stack, but the workflow's author named its agents all the same.
    expect(turnEvidenceRequirement({ upfrontSourceSensitive: true, channel: "scene", workflowDepth: 0 })).toBeUndefined();
    expect(turnEvidenceRequirement({ upfrontSourceSensitive: true, channel: "eval", workflowDepth: 1 })).toBeUndefined();
    expect(turnEvidenceRequirement({ upfrontSourceSensitive: true, channel: "cli", workflowDepth: 0, directiveAgent: "web_coder" })).toBeUndefined();
  });
});
