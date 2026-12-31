import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubAgentRunOptions, SubAgentRunResult } from "../agent/sub-agent.js";

const runSubAgentMock = vi.fn(async ({ agentName, task }: SubAgentRunOptions) => {
  if (agentName === "agent_architect") {
    return JSON.stringify({
      agentName: "investor_memo_writer",
      description: "Writes focused investor memos.",
      systemPrompt: "Write a concise investor memo grounded in the provided task.",
      tools: ["read_file", "write_file"],
      maxIterations: 4,
      model: {
        primary: "lmstudio/qwen/qwen3.6-35b-a3b",
        temperature: 0.1,
      },
    });
  }

  if (agentName.startsWith("ephemeral:")) {
    return `${agentName}:${task}:done`;
  }

  return `${agentName}:${task}`;
});

const collectTaskBidsMock = vi.fn(async (): Promise<Array<Record<string, unknown>>> => []);
const clearTaskBidsMock = vi.fn();
const isAutonomousBiddingStartedMock = vi.fn(() => true);
// Default stats include a realistic write_file call so artifact-task tests
// (anything matching WORKSPACE_MUTATION_TASK_RE with an artifact tool
// granted) don't trip the new ephemeral-agent narrative-only guard. Specific
// tests override this when they want a failure path.
const runSubAgentWithStatsMock = vi.hoisted(() => vi.fn(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
  output: await runSubAgentMock(args),
  stats: {
    agentName: args.agentName,
    sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
    promptChars: 0,
    userContentChars: String(args.task ?? "").length,
    toolCount: 1,
    toolNames: ["write_file"],
    iterations: 1,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    maxIterations: 5,
    model: "mock",
    capabilities: [],
    terminalState: "completed",
  },
})));

vi.mock("../agent/sub-agent.js", () => ({
  runSubAgent: runSubAgentMock,
  runSubAgentWithStats: runSubAgentWithStatsMock,
}));

vi.mock("../swarm/bidding.js", async () => {
  const actual = await vi.importActual<typeof import("../swarm/bidding.js")>("../swarm/bidding.js");
  return {
    ...actual,
    collectTaskBids: collectTaskBidsMock,
    clearTaskBids: clearTaskBidsMock,
    isAutonomousBiddingStarted: isAutonomousBiddingStartedMock,
  };
});

describe("create_ephemeral_agent policy", () => {
  beforeEach(() => {
    vi.resetModules();
    runSubAgentMock.mockClear();
    runSubAgentWithStatsMock.mockClear();
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: await runSubAgentMock(args),
      stats: {
        agentName: args.agentName,
        sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
        promptChars: 0,
        userContentChars: String(args.task ?? "").length,
        toolCount: 1,
        toolNames: ["write_file"],
        iterations: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 5,
        model: "mock",
        capabilities: [],
        terminalState: "completed",
      },
    }));
    collectTaskBidsMock.mockReset();
    clearTaskBidsMock.mockReset();
    isAutonomousBiddingStartedMock.mockReset();
    isAutonomousBiddingStartedMock.mockReturnValue(true);
  });

  afterEach(() => {
    delete process.env["SAI_CONFIG_PATH"];
    vi.resetModules();
  });

  it("rejects mixed execution families for ephemeral agents", async () => {
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const createEphemeralAgent = getTool("create_ephemeral_agent");
    expect(createEphemeralAgent).toBeTruthy();

    const result = await createEphemeralAgent!.execute({
      agentName: "mixed_operator",
      systemPrompt: "You are a mixed operator. RULES: use tools carefully and stop when complete.",
      tools: ["shell_exec", "mcp__playwright__browser_navigate"],
      task: "Do multiple privileged things",
    }, {
      sessionId: "test-session",
      workspacePath: "/workspace",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("cannot mix multiple execution families");
    expect(result.rejectedBeforeEffect).toBe(true);
  }, 15000);

  it("rejects overly broad ephemeral coordinators", async () => {
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const createEphemeralAgent = getTool("create_ephemeral_agent");
    expect(createEphemeralAgent).toBeTruthy();

    const result = await createEphemeralAgent!.execute({
      agentName: "broad_coordinator",
      systemPrompt: "You are a coordinator. RULES: coordinate and stop.",
      tools: ["parallel_delegate", "shell_exec", "read_file"],
      task: "Coordinate and execute",
    }, {
      sessionId: "test-session",
      workspacePath: "/workspace",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("parallel_delegate");
    expect(result.rejectedBeforeEffect).toBe(true);
  }, 15000);

  // The two refusals above and the two below are each marked as turned away before anything ran
  // (ToolResult.rejectedBeforeEffect). That mark gives the turn's one create_ephemeral_agent call back
  // for a corrected grant; without it the E2E run (2026-10-07) had its corrected call turned away as
  // over the cap and answered without running anything. runtime-rejected-call-cap.test.ts stubs this
  // tool with a result that already carries the mark, so only these tests see the tool set it.
  it("marks a call missing its spec as turned away before any effect", async () => {
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const result = await getTool("create_ephemeral_agent")!.execute({
      agentName: "prime_calculator",
      tools: ["read_file"],
    }, {
      sessionId: "test-session",
      workspacePath: "/workspace",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("are required");
    expect(result.rejectedBeforeEffect).toBe(true);
  }, 15000);

  // The rejection itself needs no embedding backend; only the suggested tools (the skipped test
  // below) do.
  it("marks a grant of an unknown tool as turned away before any effect", async () => {
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const result = await getTool("create_ephemeral_agent")!.execute({
      agentName: "current_docs_researcher",
      systemPrompt: "Use current public documentation and cite sources.",
      tools: ["google_search_the_web", "web_fetch"],
      task: "Find current documentation for an integration feature.",
    }, {
      sessionId: "test-session",
      workspacePath: "/workspace",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Unknown tool(s) requested: google_search_the_web");
    expect(result.rejectedBeforeEffect).toBe(true);
  }, 15000);

  it("accepts research-shaped ephemeral agents that include web_search", async () => {
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const createEphemeralAgent = getTool("create_ephemeral_agent");
    expect(createEphemeralAgent).toBeTruthy();

    const result = await createEphemeralAgent!.execute({
      agentName: "external_sourcing_researcher",
      description: "External sourcing specialist for current product options and integration constraints.",
      systemPrompt: "You are a senior sourcing researcher. Component Sourcing: Specific product options from current vendor pages with pricing and availability.",
      tools: ["web_search", "web_fetch", "read_file"],
      task: "Erstelle einen aktuellen Sourcing-Leitfaden mit konkreten Produktnamen.",
    }, {
      sessionId: "test-session",
      workspacePath: "/workspace",
    });

    expect(result.success).toBe(true);
  }, 15000);

  it("hands an ephemeral run inside a pausing fan-out its caller's wind-down, notes and decision on the user's message", async () => {
    // agent/steering-checkpoint.ts fanOutRunOptions: a piece of such a fan-out wraps up on `stop`,
    // leaves the user's message to its caller and reads the caller's notes, as a delegated specialist does.
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const spec = {
      agentName: "external_sourcing_researcher",
      description: "External sourcing specialist for current product options and integration constraints.",
      systemPrompt: "You are a senior sourcing researcher. Component Sourcing: Specific product options from current vendor pages with pricing and availability.",
      tools: ["web_search", "web_fetch", "read_file"],
      task: "Erstelle einen aktuellen Sourcing-Leitfaden mit konkreten Produktnamen.",
    };
    const lastRun = () => runSubAgentMock.mock.calls.at(-1)?.[0] as SubAgentRunOptions | undefined;
    const windDown = new AbortController();
    const callerNotes = { since: () => [] };
    const piece = { workspacePath: "/workspace", _steeringCheckpointOwned: true as const, windDownSignal: windDown.signal, callerNotes };

    expect((await getTool("create_ephemeral_agent")!.execute(spec, { sessionId: "test-session", ...piece })).success).toBe(true);
    expect(lastRun()?.callerDecidesOnSteering).toBe(true);
    expect(lastRun()?.windDownSignal).toBe(windDown.signal);
    expect(lastRun()?.callerNotes).toBe(callerNotes);
    expect((await getTool("create_ephemeral_agent")!.execute(spec, { sessionId: "test-session-2", workspacePath: "/workspace" })).success).toBe(true);
    expect(lastRun()?.callerDecidesOnSteering).toBeUndefined();
    expect(lastRun()?.windDownSignal).toBeUndefined();
    expect(lastRun()?.callerNotes).toBeUndefined();

    // A knowledge base's worker (use_knowledge_base) started by such a piece, the same way.
    const { runEphemeralWorker } = await import("../tools/ephemeral-agent-factory.js");
    const worker = { agentName: "kb_worker", task: spec.task, systemPrompt: spec.systemPrompt, requestedTools: ["read_file"] };
    expect((await runEphemeralWorker({ ...worker, ctx: { sessionId: "test-session-3", ...piece } })).success).toBe(true);
    expect(lastRun()?.callerDecidesOnSteering).toBe(true);
    expect(lastRun()?.windDownSignal).toBe(windDown.signal);
    expect(lastRun()?.callerNotes).toBe(callerNotes);
    expect((await runEphemeralWorker({ ...worker, ctx: { sessionId: "test-session-4", workspacePath: "/workspace" } })).success).toBe(true);
    expect(lastRun()?.callerDecidesOnSteering).toBeUndefined();
    expect(lastRun()?.windDownSignal).toBeUndefined();
  }, 15000);

  it.skip("rejects invented ephemeral tools after semantic tool discovery", async () => { // needs live embedding/model backend
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const createEphemeralAgent = getTool("create_ephemeral_agent");
    expect(createEphemeralAgent).toBeTruthy();

    const result = await createEphemeralAgent!.execute({
      agentName: "current_docs_researcher",
      description: "Researches current public documentation and source-backed facts.",
      systemPrompt: "Use current public documentation and cite sources.",
      tools: ["google_search_the_web", "web_fetch"],
      task: "Find current documentation for an integration feature.",
    }, {
      sessionId: "test-session",
      workspacePath: "/workspace",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Unknown tool(s) requested");
    expect(result.error).toContain("search_tools/semantic tool discovery");
    expect(result.metadata?.["suggestedTools"]).toEqual(expect.arrayContaining(["web_search"]));
  }, 15000);

  // web_table is grantable and reaches the web: a temporary agent asked for a total over a table
  // at a URL holds web_table alone, and the URL-task check accepts it.
  it("grants web_table to an ephemeral agent whose task names a URL", async () => {
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const createEphemeralAgent = getTool("create_ephemeral_agent");
    const toolsParameter = (createEphemeralAgent!.parameters as { properties: { tools: { description: string } } }).properties.tools;
    expect(toolsParameter.description).toMatch(/Allowed values: .*\bweb_table\b/);

    const result = await createEphemeralAgent!.execute({
      agentName: "stock_total_reader",
      description: "Reads one stock table and totals a column.",
      systemPrompt: "Compute the requested total from the page's table with web_table.",
      tools: ["web_table"],
      task: "Wie hoch ist der Gesamtbestand am Standort Südtal laut http://www.nordlicht-werkzeuge.test/lager.html?",
    }, {
      sessionId: "test-session",
      workspacePath: "/workspace",
    });

    expect(result.success, result.error).toBe(true);
  }, 15000);

  it("accepts non-research ephemeral agents without web tools", async () => {
    // The validator must NOT fire on agents whose description is pure
    // analysis / writing / refactoring — only when the spec explicitly
    // mentions external sourcing / datasheets / current availability.
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const createEphemeralAgent = getTool("create_ephemeral_agent");
    expect(createEphemeralAgent).toBeTruthy();

    const result = await createEphemeralAgent!.execute({
      agentName: "investor_memo_writer",
      description: "Writes focused investor memos from inline context.",
      systemPrompt: "Write a concise investor memo grounded in the provided task.",
      tools: ["read_file", "write_file"],
      task: "Draft an investor memo summarizing the attached pitch deck.",
    }, {
      sessionId: "test-session",
      workspacePath: "/workspace",
    });

    expect(result.success).toBe(true);
  }, 15000);

  // The narrative-only guard (31612733) judged an ephemeral run by the verbs of its task. It now runs
  // when the delegation declares a file, or — declaring nothing — when the agent was granted a tool
  // that renders a document (ARTIFACT_BUILDER_TOOLS), or when the run's own output claims a write it
  // never made. A declared "answer" is taken at its word unless the output claims a write.
  describe("the narrative-only guard: declared, a builder tool granted, or a claimed write", () => {
    const run = async (args: Record<string, unknown>, output: string, toolNames: string[] = [], more: Partial<SubAgentRunResult> = {}) => {
      runSubAgentWithStatsMock.mockImplementationOnce(async (opts: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
        output,
        stats: {
          agentName: opts.agentName,
          sessionId: `sub:${opts.parentSessionId}:${opts.agentName}:test`,
          promptChars: 0,
          userContentChars: 0,
          toolCount: toolNames.length,
          toolNames,
          iterations: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 5,
          model: "mock",
          capabilities: [],
          terminalState: "completed",
        },
        ...more,
      }));
      const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
      return getTool("create_ephemeral_agent")!.execute({
        agentName: "memo_writer",
        description: "Writes a memo from inline context.",
        systemPrompt: "Write what the task asks for.",
        ...args,
      }, { sessionId: "ephemeral-guard", workspacePath: "/workspace" });
    };
    const narration = "This is a substantial memo with five sections. Given its size, I'll write it in one go.";
    const prose = "The pitch deck argues for a two-sided marketplace; its unit economics rest on a 14-month payback.";

    it("fails an undeclared run granted a document builder that only narrated", async () => {
      const result = await run({ tools: ["read_file", "generate_document"], task: "The investor memo." }, narration);
      expect(result.success).toBe(false);
      expect(result.metadata?.["narrativeOnly"]).toBe(true);
    }, 15000);

    it("passes an undeclared prose answer from a run granted only write_file", async () => {
      const result = await run({ tools: ["read_file", "write_file"], task: "Summarize the pitch deck; change nothing." }, prose);
      expect(result.success).toBe(true);
    }, 15000);

    it("fails an undeclared run granted only write_file whose output claims a file it never wrote", async () => {
      const result = await run({ tools: ["read_file", "write_file"], task: "Summarize the pitch deck." }, "I saved the memo as memo.md. " + prose);
      expect(result.success).toBe(false);
      expect(result.metadata?.["narrativeOnly"]).toBe(true);
    }, 15000);

    it("does not fail one whose write the person declined: the run says beside it that no file was made", async () => {
      const declined = { toolFailures: [{ agent: "ephemeral:memo_writer", tool: "write_file", error: "Tool 'write_file' execution denied by user.", declinedByUser: true as const }] };
      const said = "I saved the memo as memo.md.\n\n(This run made no file in this workspace.)";
      const result = await run({ tools: ["read_file", "write_file"], task: "Summarize the pitch deck." }, said, ["write_file"], declined);
      expect(result).toMatchObject({ success: true, output: expect.stringContaining(said) });
    }, 15000);

    it("takes a declaration at its word: \"file\" fails a write_file-only narration, \"answer\" passes a builder's prose", async () => {
      const asked = await run({ tools: ["read_file", "write_file"], task: "The investor memo.", deliverable: "file" }, narration);
      expect(asked.success).toBe(false);
      const answered = await run({ tools: ["read_file", "generate_document"], task: "The investor memo.", deliverable: "answer" }, prose);
      expect(answered.success).toBe(true);
    }, 15000);

    it("takes work on another machine for the file that was asked for, and hands on that it was done there", async () => {
      const written = "I saved the packing list as C:\\Lists\\packing.txt on Office PC.";
      const args = { tools: ["read_file", "write_file", "computer_click", "computer_type"], task: "The packing list, in the editor on Office PC.", deliverable: "file" };
      const there = await run(args, written, ["computer_type"], { workedElsewhere: true });
      expect(there.success).toBe(true);
      expect(there.metadata).toMatchObject({ workedElsewhere: true });
      // Nor does one that declared nothing make its own words untrue.
      const { deliverable: _declared, ...undeclared } = args;
      const said = "The packing list has been saved as packing.md on Office PC.";
      expect(await run(undeclared, said, ["computer_type"], { workedElsewhere: true })).toMatchObject({ success: true });
      expect(await run(undeclared, said, ["computer_click"])).toMatchObject({ success: false, metadata: { narrativeOnly: true } });
      const nowhere = await run(args, written, ["computer_click"]);
      expect(nowhere).toMatchObject({ success: false, metadata: { narrativeOnly: true } });
      expect(nowhere.metadata).not.toHaveProperty("workedElsewhere");
    }, 15000);

    it("does not take a picture of its browser for it, and hands the picture on", async () => {
      const picture = { filename: "shot.png", outputPath: "generated/mcp/shot.png", screenshot: true };
      const args = { tools: ["read_file", "write_file", "mcp__playwright__browser_screenshot"], task: "The price list of the shop.", deliverable: "file" };
      const seen = await run(args, narration, ["mcp__playwright__browser_screenshot"], { artifacts: [picture] });
      expect(seen).toMatchObject({ success: false, metadata: { narrativeOnly: true } });
      const made = await run(args, "The list is in prices.md.", ["mcp__playwright__browser_screenshot"], { artifacts: [picture, { filename: "prices.md", outputPath: "generated/prices.md" }] });
      expect(made.success).toBe(true);
      expect(made.metadata?.["artifacts"]).toContainEqual(picture);
    }, 15000);
  });

  it("hands back each run under it that masked figures, with its own files (agent/delegated-run-record.ts)", async () => {
    // Its delegation's files are every run's; the turn names only the masked run's as unrun.
    const MASKED = { attempted: 1, failed: 1, succeededWithOutput: 0, unobservedFigures: 2 };
    const PRIMES = { filename: "primes.js", outputPath: "generated/primes.js", sourceTool: "write_file" };
    const REPORT = { filename: "report.md", outputPath: "generated/report.md", sourceTool: "write_file" };
    const maskedRuns = [{ agentName: "coder", executions: MASKED, artifacts: [PRIMES] }];
    runSubAgentWithStatsMock.mockImplementationOnce(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: "Der Bericht ist geschrieben; die Zählung lief nicht.",
      stats: {
        agentName: args.agentName,
        sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
        promptChars: 0,
        userContentChars: 0,
        toolCount: 2,
        toolNames: ["write_file", "delegate_to_agent"],
        iterations: 2,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 5,
        model: "mock",
        capabilities: [],
        terminalState: "completed",
      },
      artifacts: [PRIMES, REPORT],
      executions: MASKED,
      maskedRuns,
    }));
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const result = await getTool("create_ephemeral_agent")!.execute({
      agentName: "prime_report_writer",
      description: "Writes a report on a prime count from inline context.",
      systemPrompt: "Write the report the task asks for.",
      tools: ["read_file", "write_file"],
      task: "Write generated/report.md about counting the primes.",
    }, {
      sessionId: "test-session",
      workspacePath: "/workspace",
    });

    expect(result.metadata?.["specialistExecutions"]).toEqual(MASKED);
    expect(result.metadata?.["maskedRuns"]).toEqual(maskedRuns);
  }, 15000);

  it("generates and starts an ephemeral agent when the best skill match is below threshold", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-ephemeral-threshold-"));
    const configPath = join(tempDir, "starlingai.json");

    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "lmstudio/qwen3.5-4b" },
        },
        ephemeralGeneration: {
          enabled: true,
          skillMatchThreshold: 0.75,
          architectAgentName: "agent_architect",
        },
      },
      subAgents: {
        researcher: {
          description: "Finds web documentation.",
          tools: ["web_search"],
          maxIterations: 4,
        },
        agent_architect: {
          description: "Designs ephemeral agents.",
          tools: ["list_agents"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    collectTaskBidsMock.mockResolvedValue([
      {
        agentName: "researcher",
        confidence: "low",
        matchedTerms: ["memo"],
        score: 0.4,
      },
    ]);

    try {
      const [{ getTool }] = await Promise.all([
        import("../tools/registry.js"),
        import("../tools/sub-agent.js"),
      ]);

      const parallelDelegate = getTool("parallel_delegate");
      expect(parallelDelegate).toBeTruthy();

      const result = await parallelDelegate!.execute({
        tasks: [
          {
            task: "Draft an investor memo focused on unit economics.",
            routingQuery: "investor memo unit economics",
            skillMatchThreshold: 0.75,
          },
        ],
      }, {
        sessionId: "threshold-session",
        workspacePath: tempDir,
      });

      expect(result.success).toBe(true);
      expect(result.output).toContain("ephemeral:investor_memo_writer");
      expect(runSubAgentMock).toHaveBeenCalledTimes(2);
      expect(runSubAgentMock.mock.calls[0]?.[0]?.agentName).toBe("agent_architect");
      expect(runSubAgentMock.mock.calls[1]?.[0]?.agentName).toBe("ephemeral:investor_memo_writer");
      expect(runSubAgentMock.mock.calls[1]?.[0]?.task).toBe("Draft an investor memo focused on unit economics.");
      expect(runSubAgentMock.mock.calls[1]?.[0]?.inlineConfig?.model?.primary).toBe("lmstudio/qwen/qwen3.6-35b-a3b");
      expect(runSubAgentMock.mock.calls.some((call) => call[0]?.agentName === "researcher")).toBe(false);
      // A piece of a fan-out that pauses for the user's message, designed and run on the spot: both
      // runs wrap up on the caller's `stop`, leave the message to the caller and read its notes.
      for (const call of runSubAgentMock.mock.calls) {
        expect(call[0]?.callerDecidesOnSteering).toBe(true);
        expect(call[0]?.windDownSignal).toBeInstanceOf(AbortSignal);
        expect(call[0]?.callerNotes?.since(0)).toEqual([]);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it.skip("prefers a high-confidence catalog agent over architect fallback for current-news tasks", async () => { // needs live embedding/model backend
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-ephemeral-high-confidence-route-"));
    const configPath = join(tempDir, "starlingai.json");

    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "lmstudio/qwen3.5-4b" },
        },
        ephemeralGeneration: {
          enabled: true,
          skillMatchThreshold: 0.75,
          architectAgentName: "agent_architect",
        },
      },
      subAgents: {
        researcher: {
          description: "Finds facts on the web and summarizes them.",
          capabilities: ["web research", "documentation lookup", "source triangulation"],
          tags: ["research", "web", "docs"],
          tools: ["web_search", "web_fetch"],
          maxIterations: 4,
        },
        web_task_coordinator: {
          description: "Coordinator for freshness-sensitive web tasks that need research, browser interaction, and evidence synthesis.",
          capabilities: ["multi-agent coordination", "web retrieval", "browser orchestration", "evidence synthesis"],
          tags: ["coordination", "web", "browser", "research"],
          tools: ["search_agents", "delegate_to_agent", "parallel_delegate", "run_task_graph"],
          maxIterations: 6,
        },
        agent_architect: {
          description: "Designs ephemeral agents.",
          tools: ["list_agents"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    collectTaskBidsMock.mockResolvedValue([]);

    try {
      const [{ getTool }] = await Promise.all([
        import("../tools/registry.js"),
        import("../tools/sub-agent.js"),
      ]);

      const parallelDelegate = getTool("parallel_delegate");
      expect(parallelDelegate).toBeTruthy();

      const result = await parallelDelegate!.execute({
        tasks: [
          {
            task: "Collect today's top headlines from major German and international sources.",
            routingQuery: "today top headlines current news",
            skillMatchThreshold: 0.75,
          },
        ],
      }, {
        sessionId: "high-confidence-route-session",
        workspacePath: tempDir,
      });

      expect(result.success).toBe(true);
      expect(result.output).toContain("web_task_coordinator");
      expect(runSubAgentMock.mock.calls.some((call) => call[0]?.agentName === "agent_architect")).toBe(false);
      expect(runSubAgentMock.mock.calls[0]?.[0]?.agentName).toBe("web_task_coordinator");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it("accepts architect responses that append trailing text after the JSON object", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-ephemeral-trailing-json-"));
    const configPath = join(tempDir, "starlingai.json");

    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "lmstudio/qwen3.5-4b" },
        },
        ephemeralGeneration: {
          enabled: true,
          skillMatchThreshold: 0.75,
          architectAgentName: "agent_architect",
        },
      },
      subAgents: {
        researcher: {
          description: "Finds web documentation.",
          tools: ["web_search"],
          maxIterations: 4,
        },
        agent_architect: {
          description: "Designs ephemeral agents.",
          tools: ["list_agents"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    collectTaskBidsMock.mockResolvedValue([]);

    runSubAgentMock.mockImplementation(async ({ agentName, task }: SubAgentRunOptions) => {
      if (agentName === "agent_architect") {
        return `${JSON.stringify({
          agentName: "headline_fetcher",
          description: "Fetches current headlines.",
          systemPrompt: "Fetch current headlines and stop when enough evidence is collected.",
          tools: ["web_search", "web_fetch"],
          maxIterations: 4,
          model: {
            primary: "lmstudio/qwen/qwen3.6-35b-a3b",
            temperature: 0.1,
          },
        })}\nNEXT ACTION: use the agent above.`;
      }

      if (agentName.startsWith("ephemeral:")) {
        return `${agentName}:${task}:done`;
      }

      return `${agentName}:${task}`;
    });

    try {
      const [{ getTool }] = await Promise.all([
        import("../tools/registry.js"),
        import("../tools/sub-agent.js"),
      ]);

      const parallelDelegate = getTool("parallel_delegate");
      expect(parallelDelegate).toBeTruthy();

      const result = await parallelDelegate!.execute({
        tasks: [
          {
            task: "Collect today's top headlines.",
            routingQuery: "today top headlines current news",
            skillMatchThreshold: 0.75,
          },
        ],
      }, {
        sessionId: "trailing-json-session",
        workspacePath: tempDir,
      });

      expect(result.success).toBe(true);
      expect(result.output).toContain("ephemeral:headline_fetcher");
      expect(runSubAgentMock.mock.calls[0]?.[0]?.agentName).toBe("agent_architect");
      expect(runSubAgentMock.mock.calls[1]?.[0]?.agentName).toBe("ephemeral:headline_fetcher");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it("treats architect-generated ephemeral agents that hit max iterations as failure", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-ephemeral-failure-"));
    const configPath = join(tempDir, "starlingai.json");

    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "lmstudio/qwen3.5-4b" },
        },
        ephemeralGeneration: {
          enabled: true,
          skillMatchThreshold: 0.75,
          architectAgentName: "agent_architect",
        },
      },
      subAgents: {
        researcher: {
          description: "Finds web documentation.",
          tools: ["web_search"],
          maxIterations: 4,
        },
        agent_architect: {
          description: "Designs ephemeral agents.",
          tools: ["list_agents"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    collectTaskBidsMock.mockResolvedValue([
      {
        agentName: "researcher",
        confidence: "low",
        matchedTerms: ["memo"],
        score: 0.4,
      },
    ]);

    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (String(args.agentName).startsWith("ephemeral:")) {
        return {
          output: "Let me try with an empty string or null for the sessionId:",
          stats: {
            agentName: args.agentName,
            sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
            promptChars: 0,
            userContentChars: String(args.task ?? "").length,
            toolCount: 6,
            toolNames: ["computer_list_windows"],
            iterations: 6,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 6,
            model: "mock",
            capabilities: [],
            terminalState: "max_iterations",
          },
        };
      }

      return {
        output: await runSubAgentMock(args),
        stats: {
          agentName: args.agentName,
          sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
          promptChars: 0,
          userContentChars: String(args.task ?? "").length,
          toolCount: 0,
          toolNames: [],
          iterations: 0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 5,
          model: "mock",
          capabilities: [],
          terminalState: "completed",
        },
      };
    });

    try {
      const [{ getTool }] = await Promise.all([
        import("../tools/registry.js"),
        import("../tools/sub-agent.js"),
      ]);

      const parallelDelegate = getTool("parallel_delegate");
      expect(parallelDelegate).toBeTruthy();

      const result = await parallelDelegate!.execute({
        tasks: [
          {
            task: "Draft an investor memo focused on unit economics.",
            routingQuery: "investor memo unit economics",
            skillMatchThreshold: 0.75,
          },
        ],
      }, {
        sessionId: "threshold-session-failure",
        workspacePath: tempDir,
      });

      expect(result.success).toBe(false);
      expect(result.output).toContain("could not complete the task");
      expect(runSubAgentMock.mock.calls[0]?.[0]?.agentName).toBe("agent_architect");
      expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("grants higher iteration cap for computer-use ephemeral agents", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "sai-test-"));
    writeFileSync(
      join(tempDir, "starlingai.json"),
      JSON.stringify({
        workspacePath: tempDir,
        server: { port: 0 },
        llm: { providers: [{ name: "mock", type: "openai", baseUrl: "http://localhost:1234/v1", apiKey: "k", models: ["m"] }] },
        agents: {
          defaults: { model: { primary: "m" } },
          ephemeralGeneration: { enabled: true, skillMatchThreshold: 0.75, architectAgentName: "agent_architect" },
          catalog: {
            agent_architect: {
              description: "Designs agents",
              capabilities: [],
              tags: [],
              tools: [],
            },
          },
        },
        subAgents: { agent_architect: { description: "Designs ephemeral agents.", systemPrompt: "Return the agent spec as JSON.", tools: [], maxIterations: 1 } },
      }),
    );
    process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");

    // Architect returns a computer-use ephemeral agent with maxIterations=5
    runSubAgentMock.mockImplementation(async ({ agentName }: SubAgentRunOptions) => {
      if (agentName === "agent_architect") {
        return JSON.stringify({
          agentName: "desktop_clicker",
          description: "Clicks things on screen",
          systemPrompt: "You click UI elements. Do not repeat identical tool calls.",
          tools: ["computer_list_windows", "computer_focus_window", "computer_snapshot", "computer_click", "computer_type"],
          maxIterations: 5,
          model: { primary: "m", temperature: 0.1 },
        });
      }
      return `${agentName}:done`;
    });

    collectTaskBidsMock.mockResolvedValue([]);

    // Mock runSubAgentWithStats to capture the inlineConfig maxIterations
    let capturedMaxIterations: number | undefined;
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (String(args.agentName).startsWith("ephemeral:")) {
        capturedMaxIterations = args.inlineConfig?.maxIterations;
      }
      return {
        output: await runSubAgentMock(args),
        stats: {
          agentName: args.agentName,
          sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
          promptChars: 0,
          userContentChars: String(args.task ?? "").length,
          toolCount: 0,
          toolNames: [],
          iterations: 0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 20,
          model: "mock",
          capabilities: [],
          terminalState: "completed",
        },
      };
    });

    try {
      const [{ getTool }] = await Promise.all([
        import("../tools/registry.js"),
        import("../tools/sub-agent.js"),
      ]);

      const parallelDelegate = getTool("parallel_delegate");
      expect(parallelDelegate).toBeTruthy();

      await parallelDelegate!.execute({
        tasks: [
          {
            task: "Click the button on screen",
            routingQuery: "desktop automation click button",
            skillMatchThreshold: 0.75,
          },
        ],
      }, {
        sessionId: "computer-iter-test",
        workspacePath: tempDir,
      });

      // The architect was called, then the ephemeral agent was run
      // Because the ephemeral has computer tools, maxIterations should be raised
      // from the architect's 5 to at least 8 (the floor for computer-use)
      expect(capturedMaxIterations).toBeDefined();
      expect(capturedMaxIterations).toBeGreaterThanOrEqual(8);
      expect(capturedMaxIterations).toBeLessThanOrEqual(20);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15_000);
});