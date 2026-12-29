import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SwarmState } from "../tools/registry.js";
import type { SubAgentRunOptions, SubAgentRunResult } from "../agent/sub-agent.js";

const runSubAgentMock = vi.fn(async ({ agentName, task }: SubAgentRunOptions) => `${agentName}:${task}`);
// Default stats include a realistic write_file call so artifact-task tests
// (anything matching WORKSPACE_MUTATION_TASK_RE for an agent with artifact
// tools) don't false-positive on the deliverable-miss classifier. Specific
// tests override this when they want a failure path.
const runSubAgentWithStatsMock = vi.fn(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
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
    terminalState: "completed" as const,
  },
}));

vi.mock("../agent/sub-agent.js", () => ({
  runSubAgent: runSubAgentMock,
  runSubAgentWithStats: runSubAgentWithStatsMock,
}));

describe("swarm orchestration tools", () => {
  const tempDirs: string[] = [];
  // The workspace of a test that writes no config of its own: a delegation reads the promoted agents
  // and the outcomes ledger from its tool context's workspace.
  let testWorkspace = "";

  beforeEach(() => {
    testWorkspace = mkdtempSync(join(tmpdir(), "guardedclaw-swarm-workspace-"));
    tempDirs.push(testWorkspace);
  });

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    delete process.env["SAI_CONFIG_PATH"];
    vi.resetModules();
    const { resetConfigForTests } = await import("../config/loader.js");
    resetConfigForTests();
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
    vi.resetModules();
    const memory = await import("../swarm/memory.js");
    await memory.resetSharedMemoryForTests();

    const configLoader = await import("../config/loader.js");
    configLoader.resetConfigForTests();
  });

  it("falls back to an alternative agent and updates swarm state", async () => {
    runSubAgentMock.mockImplementation(async ({ agentName, task }: SubAgentRunOptions) => {
      if (agentName === "researcher") return `Error: failed to complete ${task}`;
      return `${agentName}:${task}:ok`;
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Find and summarize docs",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "researcher",
      fallbackAgents: ["retrieval_analyst"],
      task: "Find API docs",
    }, {
      sessionId: "session-1",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("retrieval_analyst");

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.status).toBe("completed");
    expect(tasks[0]?.attempts).toHaveLength(2);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("researcher");
    expect(tasks[0]?.attempts[1]?.agentName).toBe("retrieval_analyst");
  }, 30_000);

  it("does not claim or execute a task when its scoped lease is already held", async () => {
    const [{ getTool }, { acquireTaskLease, releaseTaskLease }] = await Promise.all([
      import("../tools/registry.js"),
      import("../swarm/locks.js"),
      import("../tools/sub-agent.js"),
    ]).then(([registry, locks]) => [registry, locks] as const);
    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const sessionId = "lease-contention-session";
    const taskId = "task_1";
    const task = "Collect docs";
    const lease = await acquireTaskLease({
      sessionId,
      taskId,
      taskSignature: "collect docs::collect docs::",
      workspacePath: testWorkspace,
    }, 5_000);
    expect(lease).not.toBeNull();

    try {
      const swarmState: SwarmState = {
        objective: "Collect docs",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        tasks: {},
      };
      const result = await delegate!.execute({
        agentName: "researcher",
        taskId,
        taskTitle: task,
        task,
      }, { sessionId, workspacePath: testWorkspace, swarmState });

      // success:false — a contended task with NO published winner result must not
      // let task graphs or parallel slices record a completion.
      expect(result.success).toBe(false);
      expect(result.error).toContain("already claimed");
      expect(result.metadata?.["leaseContended"]).toBe(true);
      expect(result.metadata?.["inFlight"]).toBe(true);
      expect(runSubAgentWithStatsMock).not.toHaveBeenCalled();
      expect(swarmState.tasks[taskId]?.status).not.toBe("running");
      expect(swarmState.tasks[taskId]?.attempts).toHaveLength(0);

      // DST-103: once the owning worker publishes its fence-guarded result, a
      // contender FOLLOWS it — success with the winner's output, still no local run.
      const { publishTaskLeaseResult } = await import("../swarm/locks.js");
      expect(await publishTaskLeaseResult(lease!, {
        status: "completed",
        output: "winner's collected docs",
        agentName: "researcher",
        finishedAt: new Date().toISOString(),
      })).toBe(true);
      const followed = await delegate!.execute({
        agentName: "researcher",
        taskId,
        taskTitle: task,
        task,
      }, { sessionId, workspacePath: testWorkspace, swarmState });
      expect(followed.success).toBe(true);
      expect(followed.output).toContain("winner's collected docs");
      expect(followed.metadata?.["followedWinnerResult"]).toBe(true);
      expect(followed.metadata?.["winnerAgent"]).toBe("researcher");
      expect(runSubAgentWithStatsMock).not.toHaveBeenCalled();
    } finally {
      await releaseTaskLease(lease!);
    }
  }, 30_000);

  it("treats sub-agent exit-code stubs as failures and continues to fallback agents", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (args.agentName === "web_task_coordinator") {
        return {
          output: "Sub-agent 'web_task_coordinator' exited with code 125. Output:",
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
            outcome: "success",
          },
        };
      }

      return {
        output: `${args.agentName}: gathered live headlines`,
        stats: {
          agentName: args.agentName,
          sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
          promptChars: 0,
          userContentChars: String(args.task ?? "").length,
          toolCount: 2,
          toolNames: ["web_search", "web_fetch"],
          iterations: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 5,
          model: "mock",
          capabilities: [],
          terminalState: "completed",
          outcome: "success",
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const result = await delegate!.execute({
      agentName: "web_task_coordinator",
      fallbackAgents: ["researcher"],
      task: "Ermittle die aktuellen Top-Headlines von heute.",
    }, {
      sessionId: "session-exit-code-fallback",
      workspacePath: testWorkspace,
      swarmState: {
        objective: "Fetch headlines",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        tasks: {},
      },
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("researcher");
    expect(result.metadata?.["attemptedAgents"]).toEqual(["web_task_coordinator", "researcher"]);
    expect(runSubAgentWithStatsMock.mock.calls.map((call) => call[0].agentName)).toEqual(["web_task_coordinator", "researcher"]);
  }, 30_000);

  it("reuses session/task memory for duplicate research delegations instead of spawning another researcher", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-swarm-memory-reuse-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "mock-model" },
        },
      },
      subAgents: {
        researcher: {
          description: "Research specialist.",
          tools: ["web_search", "web_fetch"],
          capabilities: ["research", "documentation lookup"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    const memory = await import("../swarm/memory.js");
    await memory.writeSharedFact(
      "session-memory-reuse",
      "a2a_protocol_sources",
      "A2A Protocol Primary Sources: official specification https://a2a-protocol.org/latest/specification/ and repository https://github.com/a2aproject/A2A",
    );
    await memory.appendPartialResult({
      sessionId: "session-memory-reuse",
      taskId: "task_a2a_sources",
      agentName: "researcher",
      content: "A2A official specification: https://a2a-protocol.org/latest/specification/ ; GitHub repository: https://github.com/a2aproject/A2A",
      ts: new Date().toISOString(),
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Find A2A sources",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "researcher",
      task: "Find citation-grade primary sources for the A2A protocol and summarize the official specification.",
      routingQuery: "A2A protocol official specification primary sources",
    }, {
      sessionId: "session-memory-reuse",
      workspacePath: tempDir,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("https://a2a-protocol.org/latest/specification/");
    expect(result.metadata?.["reusedFromSessionMemory"]).toBe(true);
    // The result is evidence, relayable as it stands: no runtime narration, fact keys or match scores
    // (E2E 2026-10-12: a verbatim relay carried "Reused relevant session/task memory" into the reply).
    expect(result.output).not.toMatch(/Reused relevant|already gathered|a2a_protocol_sources|\d+%\)/);
    expect(runSubAgentWithStatsMock).not.toHaveBeenCalled();
    expect(Object.values(swarmState.tasks)).toHaveLength(1);
    expect(Object.values(swarmState.tasks)[0]?.status).toBe("completed");
  }, 30_000);

  it("reuses protocol facts for punctuation-heavy multilingual research retries", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-memory-reuse-multilingual-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "mock-model" },
        },
      },
      subAgents: {
        researcher: {
          description: "Research specialist.",
          tools: ["web_search", "web_fetch"],
          capabilities: ["research", "documentation lookup"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    const memory = await import("../swarm/memory.js");
    await memory.writeSharedFact(
      "session-memory-reuse-multilingual",
      "a2a_protocol_v1_official_spec",
      "A2A Protocol v1.0 official specification for agent to agent communication over HTTP and gRPC.",
    );
    await memory.writeSharedFact(
      "session-memory-reuse-multilingual",
      "a2a_github_repository",
      "Official GitHub repository for the A2A protocol with SDKs, samples, and implementation guidance.",
    );
    await memory.appendPartialResult({
      sessionId: "session-memory-reuse-multilingual",
      taskId: "evidence_gather_a2a",
      agentName: "researcher",
      content: "A2A official specification, GitHub repository, and enterprise feature documentation were already collected for the protocol comparison paper.",
      ts: new Date().toISOString(),
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const result = await delegate!.execute({
      agentName: "researcher",
      task: "Sammle aktuelle, zitierfahige Quellen zum Agent-to-Agent (A2A) Protokoll - Standards, Implementierungen, Use Cases.",
    }, {
      sessionId: "session-memory-reuse-multilingual",
      workspacePath: tempDir,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("A2A Protocol v1.0 official specification");
    expect(result.output).toContain("Official GitHub repository for the A2A protocol");
    expect(result.output).not.toMatch(/Reused relevant|a2a_protocol_v1_official_spec|a2a_github_repository/);
    expect(result.metadata?.["reusedFromSessionMemory"]).toBe(true);
    expect(runSubAgentWithStatsMock).not.toHaveBeenCalled();
  }, 30_000);

  it("does NOT reuse facts gathered in a PRIOR turn — only the current mission's facts short-circuit research (audit 2f4f5fe6)", async () => {
    // Regression: a "Fable 5 LLM" question in a session that still held an
    // earlier turn's news facts was served those stale facts (researcher never
    // ran, 696ms reusedFromSessionMemory). Reuse must be scoped to the active
    // turn: prior-turn facts persist in session memory but no longer auto-short
    // a fresh delegation.
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-prior-turn-no-reuse-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: { defaults: { model: { primary: "mock-model" } } },
      subAgents: {
        researcher: {
          description: "Research specialist.",
          tools: ["web_search", "web_fetch"],
          capabilities: ["research", "documentation lookup"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    const memory = await import("../swarm/memory.js");
    // A fact that DOES topically match the query — on the old code this would
    // reuse. The only thing preventing reuse here is that it belongs to a prior
    // turn, which is exactly the property under test.
    await memory.writeSharedFact(
      "session-prior-turn-reuse",
      "a2a_protocol_sources",
      "A2A Protocol Primary Sources: official specification https://a2a-protocol.org/latest/specification/ and repository https://github.com/a2aproject/A2A",
    );
    // The next user turn begins: clear current-turn fact tracking the way
    // _runTurn does. The fact stays readable via read_shared_facts; it just no
    // longer qualifies as this turn's gathered evidence.
    memory.beginFactTurn("session-prior-turn-reuse");

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const delegate = getTool("delegate_to_agent");

    const result = await delegate!.execute({
      agentName: "researcher",
      task: "Find citation-grade primary sources for the A2A protocol and summarize the official specification.",
      routingQuery: "A2A protocol official specification primary sources",
    }, {
      sessionId: "session-prior-turn-reuse",
      workspacePath: tempDir,
    });

    expect(result.metadata?.["reusedFromSessionMemory"]).not.toBe(true);
    expect(runSubAgentWithStatsMock).toHaveBeenCalled();
    expect(runSubAgentWithStatsMock.mock.calls.map((c) => c[0].agentName)).toContain("researcher");
  }, 30_000);

  it("does NOT reuse session memory for an image-sourcing (fetch_image) delegation — it must actually run", async () => {
    // Regression (audit cdd731d6): image_sourcer has web_search so it looked
    // "research-like", and its "find/save images" task matched cached Zwinger
    // research facts, so the delegation was served from session memory and
    // image_sourcer never ran fetch_image — the deck shipped with no images.
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-image-no-reuse-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: { defaults: { model: { primary: "mock-model" } } },
      subAgents: {
        image_sourcer: {
          description: "Sources and saves verified free-license images.",
          tools: ["web_search", "web_fetch", "fetch_image", "url_inspect", "read_shared_facts", "share_finding"],
          capabilities: ["image sourcing"],
          maxIterations: 6,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    const memory = await import("../swarm/memory.js");
    // Plenty of matching research facts — these WOULD trigger reuse for a real
    // research delegation. The image step must NOT be short-circuited by them.
    await memory.writeSharedFact("session-image-no-reuse", "zwinger_facts_1", "Der Dresdner Zwinger ist ein Barockbau von Pöppelmann, erbaut 1711-1728 für August den Starken.");
    await memory.writeSharedFact("session-image-no-reuse", "zwinger_facts_2", "Das Kronentor und die Langgalerie sind zentrale Bauteile des Zwinger-Komplexes in Dresden.");

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const delegate = getTool("delegate_to_agent");

    const result = await delegate!.execute({
      agentName: "image_sourcer",
      task: "Find free-license images for the Zwinger Dresden and its sub-subjects (Kronentor, Langgalerie) and SAVE each locally via fetch_image to presentation/images.",
      routingQuery: "Zwinger Dresden images Kronentor Langgalerie",
    }, {
      sessionId: "session-image-no-reuse",
      workspacePath: tempDir,
    });

    expect(result.metadata?.["reusedFromSessionMemory"]).not.toBe(true);
    // image_sourcer actually ran (not short-circuited on cached research facts).
    expect(runSubAgentWithStatsMock).toHaveBeenCalled();
    expect(runSubAgentWithStatsMock.mock.calls.map((c) => c[0].agentName)).toContain("image_sourcer");
  }, 30_000);

  it("runs the agent asked to work on this turn's evidence, and serves only a repeat from it (E2E 2026-10-22)", async () => {
    // The verified_research_brief step delegated to evidence_analyst, then source_verifier, each with
    // the researcher's findings in its task. Both were served those findings back and never ran.
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-reuse-next-agent-"));
    tempDirs.push(tempDir);
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: { defaults: { model: { primary: "mock-model" } } },
      subAgents: {
        researcher: {
          description: "Research specialist.",
          tools: ["web_search", "web_fetch", "share_finding"],
          capabilities: ["research", "documentation lookup"],
          maxIterations: 4,
        },
        evidence_analyst: {
          description: "Builds an evidence ledger from gathered findings.",
          tools: ["read_shared_facts", "share_finding"],
          capabilities: ["evidence-ledger construction", "source-attribution preservation"],
          maxIterations: 4,
        },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    const sessionId = "session-reuse-next-agent";
    const memory = await import("../swarm/memory.js");
    await memory.writeSharedFact(sessionId, "kestrel_founded", "Kestrel Lampenbau founded 1974 (source: http://kestrel-lampen.test/)");
    await memory.writeSharedFact(sessionId, "kestrel_staff", "Kestrel Lampenbau employs 212 people (source: http://kestrel-lampen.test/)");
    await memory.appendPartialResult({
      sessionId, taskId: "task_1", agentName: "researcher",
      content: "Kestrel Lampenbau: founded 1974, 212 employees, warehouses Ostkai and Lindenhof (source: http://kestrel-lampen.test/)",
      ts: new Date().toISOString(),
    });
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
    const delegate = getTool("delegate_to_agent")!;
    const routingQuery = "Kestrel Lampenbau founded employees source";

    const analysed = await delegate.execute({
      agentName: "evidence_analyst", routingQuery, deliverable: "answer",
      task: "Build the evidence ledger for Kestrel Lampenbau from these findings, keeping each source: founded 1974, 212 employees (source: http://kestrel-lampen.test/).",
    }, { sessionId, workspacePath: tempDir });
    expect(analysed.metadata?.["reusedFromSessionMemory"]).not.toBe(true);
    expect(runSubAgentWithStatsMock.mock.calls.map((c) => c[0].agentName)).toEqual(["evidence_analyst"]);

    // The researcher asked again for what it already returned is a repeat: served, not re-run.
    const repeated = await delegate.execute({
      agentName: "researcher", routingQuery, deliverable: "answer",
      task: "Find the founding year and staff count of Kestrel Lampenbau with sources.",
    }, { sessionId, workspacePath: tempDir });
    expect(repeated.metadata?.["reusedFromSessionMemory"]).toBe(true);
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("ignores undefined fallback agents instead of attempting them", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-swarm-delegate-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "mock-model" },
        },
      },
      subAgents: {
        researcher: {
          description: "Research specialist.",
          tools: ["web_search"],
          maxIterations: 4,
        },
        retrieval_analyst: {
          description: "Retrieval analyst.",
          tools: ["read_file"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    runSubAgentMock.mockImplementation(async ({ agentName, task }: SubAgentRunOptions) => {
      if (agentName === "researcher") return `Error: failed to complete ${task}`;
      return `${agentName}:${task}:ok`;
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const result = await delegate!.execute({
      agentName: "researcher",
      fallbackAgents: ["vulnerability_analyst", "retrieval_analyst"],
      task: "Find API docs",
    }, {
      sessionId: "session-invalid-fallback",
      workspacePath: tempDir,
      swarmState: {
        objective: "Find API docs",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        tasks: {},
      },
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("retrieval_analyst");
    expect(result.metadata?.["attemptedAgents"]).toEqual(["researcher", "retrieval_analyst"]);
    expect(runSubAgentWithStatsMock.mock.calls.map((call) => call[0].agentName)).toEqual(["researcher", "retrieval_analyst"]);
  }, 30_000);

  it("drops an unknown explicit agent name and auto-routes the task instead of failing immediately", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-swarm-unknown-explicit-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "mock-model" },
        },
      },
      subAgents: {
        researcher: {
          description: "Research specialist for official protocol documentation.",
          capabilities: ["research", "documentation lookup", "web analysis"],
          tools: ["web_search", "web_fetch"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: `${args.agentName}: gathered protocol sources for ${args.task}`,
      stats: {
        agentName: args.agentName,
        sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
        promptChars: 0,
        userContentChars: String(args.task ?? "").length,
        toolCount: 1,
        toolNames: ["web_search"],
        iterations: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 5,
        model: "mock",
        capabilities: [],
        terminalState: "completed",
        outcome: "success",
      },
    }));

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Collect MCP sources",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "research_coordinator",
      task: "Recherchiere aktuelle Informationen zu MCP und sammle offizielle Quellen.",
      routingQuery: "MCP official sources protocol research",
    }, {
      sessionId: "session-unknown-explicit",
      workspacePath: tempDir,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("researcher");
    expect(result.output).not.toContain("research_coordinator");
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
    expect(runSubAgentWithStatsMock.mock.calls[0]?.[0]?.agentName).toBe("researcher");
    expect(Object.values(swarmState.tasks)).toHaveLength(1);
    expect(Object.values(swarmState.tasks)[0]?.status).toBe("completed");
  }, 30_000);

  it.skip("auto-routes unknown explicit agents inside parallel_delegate instead of dropping the research task", async () => { // needs live embedding/model backend
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-parallel-unknown-explicit-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "mock-model" },
        },
      },
      subAgents: {
        paper_author: {
          description: "Paper drafting specialist.",
          capabilities: ["paper drafting", "reports"],
          tools: ["read_shared_facts", "generate_document"],
          maxIterations: 4,
        },
        researcher: {
          description: "Research specialist for official protocol documentation.",
          capabilities: ["research", "documentation lookup", "web analysis"],
          tools: ["web_search", "web_fetch"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: `${args.agentName}: completed ${args.task}`,
      stats: {
        agentName: args.agentName,
        sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
        promptChars: 0,
        userContentChars: String(args.task ?? "").length,
        toolCount: args.agentName === "researcher" ? 1 : 0,
        toolNames: args.agentName === "researcher" ? ["web_search"] : [],
        iterations: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 5,
        model: "mock",
        capabilities: [],
        terminalState: "completed",
        outcome: "success",
      },
    }));

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const parallelDelegate = getTool("parallel_delegate");
    expect(parallelDelegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Research and draft protocol paper",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await parallelDelegate!.execute({
      tasks: [
        {
          agentName: "paper_author",
          task: "Schreibe eine kurze Struktur fuer das Paper.",
        },
        {
          agentName: "research_coordinator",
          task: "Recherchiere aktuelle Informationen zu MCP, A2A und AG-UI.",
          routingQuery: "MCP A2A AG-UI protocol official sources research",
        },
      ],
    }, {
      sessionId: "session-parallel-unknown-explicit",
      workspacePath: tempDir,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("paper_author");
    expect(result.output).toContain("researcher");
    expect(result.output).not.toContain("is not defined in config.subAgents");
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(2);
    expect(runSubAgentWithStatsMock.mock.calls.map((call) => call[0]?.agentName)).toEqual([
      "paper_author",
      "researcher",
    ]);
  }, 30_000);

  it("keeps earlier parallel task statuses when a later parallel batch fails", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-parallel-task-ids-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "mock-model" },
        },
      },
      subAgents: {
        researcher: {
          description: "Research and citation lookup specialist.",
          capabilities: ["official source lookup", "web research"],
          tools: ["web_search", "web_fetch"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const taskText = String(args.task ?? "");
      const failed = taskText.includes("Second batch");
      return {
        output: failed
          ? "Error: source lookup still incomplete."
          : `Collected verified sources for ${taskText}`,
        stats: {
          agentName: args.agentName,
          sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
          promptChars: 0,
          userContentChars: taskText.length,
          toolCount: failed ? 1 : 2,
          toolNames: failed ? ["web_search"] : ["web_search", "web_fetch"],
          iterations: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 5,
          model: "mock",
          capabilities: [],
          terminalState: "completed",
          outcome: failed ? "failure" : "success",
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const parallelDelegate = getTool("parallel_delegate");
    expect(parallelDelegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Compare protocol sources across multiple parallel batches",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const first = await parallelDelegate!.execute({
      tasks: [
        {
          agentName: "researcher",
          task: "First batch MCP sources",
        },
        {
          agentName: "researcher",
          task: "First batch A2A sources",
        },
      ],
    }, {
      sessionId: "session-parallel-ids",
      workspacePath: tempDir,
      swarmState,
    });

    const second = await parallelDelegate!.execute({
      tasks: [
        {
          agentName: "researcher",
          task: "Second batch A2A retry",
        },
        {
          agentName: "researcher",
          task: "Second batch AG-UI retry",
        },
      ],
    }, {
      sessionId: "session-parallel-ids",
      workspacePath: tempDir,
      swarmState,
    });

    expect(first.success).toBe(true);
    expect(second.success).toBe(false);
    expect(Object.keys(swarmState.tasks)).toEqual([
      "parallel_1",
      "parallel_2",
      "parallel_3",
      "parallel_4",
    ]);
    expect(swarmState.tasks["parallel_1"]?.title).toContain("First batch MCP sources");
    expect(swarmState.tasks["parallel_1"]?.status).toBe("completed");
    expect(swarmState.tasks["parallel_2"]?.title).toContain("First batch A2A sources");
    expect(swarmState.tasks["parallel_2"]?.status).toBe("completed");
    expect(swarmState.tasks["parallel_3"]?.title).toContain("Second batch A2A retry");
    expect(swarmState.tasks["parallel_3"]?.status).toBe("failed");
    expect(swarmState.tasks["parallel_4"]?.title).toContain("Second batch AG-UI retry");
    expect(swarmState.tasks["parallel_4"]?.status).toBe("failed");
  }, 30_000);

  it("forwards allowedAgents scope into delegated sub-agent runs", async () => {
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Coordinate scoped work",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "project_planner",
      task: "Plan a scoped maintenance task.",
    }, {
      sessionId: "session-allowed-scope",
      workspacePath: testWorkspace,
      swarmState,
      allowedAgents: ["project_planner", "coder"],
    });

    expect(result.success).toBe(true);
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
    expect(runSubAgentWithStatsMock.mock.calls[0]?.[0]).toMatchObject({
      agentName: "project_planner",
      allowedAgents: ["project_planner", "coder"],
    });
  });

  // Session ffe08297 (2026-10-06): a routed graph node whose top match had reached its per-agent
  // cap re-routed to that same agent forever (~750 rounds a minute for hours) — re-routing excluded
  // only ATTEMPTED agents, and a capped one is skipped without an attempt.
  it("a routed delegation whose top match is at its per-agent cap ends instead of re-routing to it forever", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-capped-reroute-"));
    tempDirs.push(tempDir);
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: { defaults: { model: { primary: "mock-model" } } },
      subAgents: {
        browser_agent: {
          description: "Browser automation specialist for web scraping: navigates pages, clicks, reads page content.",
          tools: ["browser_navigate", "browser_snapshot"],
          capabilities: ["browser automation", "web scraping"],
          maxIterations: 4,
        },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    // The live router, as it scored this query: browser_agent first at high confidence, gone only
    // when the caller excludes it.
    let routingPasses = 0;
    vi.doMock("../tools/agent-routing.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../tools/agent-routing.js")>();
      return {
        ...actual,
        resolveAgentRouting: async (query: string, opts?: { minConfidence?: "high" | "medium" | "low"; excludeAgents?: string[] }) => {
          routingPasses++;
          // Live each pass took ~155 ms; yielding keeps a runaway loop from starving the timer below.
          await new Promise((resolve) => setTimeout(resolve, 1));
          const results = (opts?.excludeAgents ?? []).includes("browser_agent")
            ? []
            : [{ name: "browser_agent", score: 0.889, confidence: "high" as const, matchedTerms: ["browser"] }];
          return {
            query, minConfidence: opts?.minConfidence ?? "medium", mode: "hybrid" as const,
            results, weakCandidates: [], gated: false, trippedAgents: [], allLowConfidence: false,
          };
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Scrape listings",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };
    const run = delegate!.execute({
      task: "Open the listing page and read the first ten offers.",
      routingQuery: "browser automation for web scraping",
    }, {
      sessionId: "session-capped-reroute",
      workspacePath: tempDir,
      swarmState,
      // browser_agent has used its per-agent calls this turn; the turn itself is far from its total.
      _turnAgentCounts: new Map([["browser_agent", 2]]),
      _turnTotalDelegationLimitOverride: 20,
    });
    const result = await Promise.race([
      run,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`delegation kept re-routing (${routingPasses} passes)`)), 10_000)),
    ]);
    vi.doUnmock("../tools/agent-routing.js");

    // The capped agent never runs; whatever the delegation falls back to afterwards is its
    // ordinary no-catalog-match path.
    expect(result).toBeDefined();
    expect(runSubAgentWithStatsMock.mock.calls.some(([opts]) => opts.agentName === "browser_agent")).toBe(false);
    // One pass finds the capped agent; the next excludes it and finds nobody (medium + low).
    expect(routingPasses).toBeLessThanOrEqual(4);
  }, 30_000);

  it("forwards shared delegation budget state into delegated sub-agent runs", async () => {
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Coordinate nested work",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };
    const sharedCounts = new Map<string, number>([["researcher", 1]]);
    const repeatLimitOverrides = { researcher: 4 };
    const onSwarmState = vi.fn();

    const result = await delegate!.execute({
      agentName: "project_planner",
      task: "Plan nested specialist work.",
    }, {
      sessionId: "session-shared-budget",
      workspacePath: testWorkspace,
      swarmState,
      onSwarmState,
      _turnAgentCounts: sharedCounts,
      _turnAgentRepeatLimitOverrides: repeatLimitOverrides,
      _turnTotalDelegationLimitOverride: 9,
    });

    expect(result.success).toBe(true);
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
    expect(runSubAgentWithStatsMock.mock.calls[0]?.[0]?._turnAgentCounts).toBe(sharedCounts);
    expect(runSubAgentWithStatsMock.mock.calls[0]?.[0]?._turnAgentRepeatLimitOverrides).toBe(repeatLimitOverrides);
    expect(runSubAgentWithStatsMock.mock.calls[0]?.[0]?._turnTotalDelegationLimitOverride).toBe(9);
    expect(runSubAgentWithStatsMock.mock.calls[0]?.[0]?.swarmState).toBe(swarmState);
    expect(runSubAgentWithStatsMock.mock.calls[0]?.[0]?.onSwarmState).toBe(onSwarmState);
  });

  it("does not let search_agents suggest the invoking coordinator itself", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-search-agents-self-exclude-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: {
            primary: "mock-model",
          },
        },
      },
      subAgents: {
        web_task_coordinator: {
          description: "Coordinator for freshness-sensitive web tasks that need research, browser interaction, and evidence synthesis.",
          capabilities: ["multi-agent coordination", "web retrieval", "browser orchestration", "evidence synthesis", "web analysis"],
          tags: ["coordination", "web", "browser", "research", "analysis"],
          tools: ["search_agents", "delegate_to_agent"],
        },
        researcher: {
          description: "Research specialist for architecture and web analysis.",
          capabilities: ["research", "web analysis", "architecture review"],
          tags: ["research", "analysis"],
          tools: ["read_file"],
        },
        evidence_analyst: {
          description: "Evidence synthesis specialist.",
          capabilities: ["analysis", "evidence synthesis"],
          tags: ["analysis"],
          tools: ["read_file"],
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    const [{ getTool }, { resetConfigForTests }] = await Promise.all([
      import("../tools/registry.js"),
      import("../config/loader.js"),
      import("../tools/sub-agent.js"),
    ]);
    resetConfigForTests();

    const searchAgents = getTool("search_agents");
    expect(searchAgents).toBeDefined();

    const result = await searchAgents!.execute({
      query: "researcher web analysis architecture",
    }, {
      sessionId: "session-self-exclude",
      workspacePath: tempDir,
      currentAgentName: "web_task_coordinator",
    });

    expect(result.success).toBe(true);
    expect(result.output).not.toContain('delegate_to_agent(agentName="web_task_coordinator"');
    expect(result.output).toContain("Self excluded from routing suggestions: web_task_coordinator");
  });

  it("clamps search_agents minConfidence=high back to medium", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-search-agents-confidence-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: {
            primary: "mock-model",
          },
        },
      },
      subAgents: {
        researcher: {
          description: "General-purpose web research specialist for public web lookup, documentation, news, security advisories, CVE tracking, and vulnerability reports.",
          capabilities: ["web research", "documentation lookup", "security advisory research", "CVE lookup"],
          tags: ["research", "security", "cve", "vulnerability"],
          tools: ["web_search", "web_fetch"],
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    const [{ getTool }, { resetConfigForTests }] = await Promise.all([
      import("../tools/registry.js"),
      import("../config/loader.js"),
      import("../tools/sub-agent.js"),
    ]);
    resetConfigForTests();

    const searchAgents = getTool("search_agents");
    expect(searchAgents).toBeDefined();

    const result = await searchAgents!.execute({
      query: "security researcher CVE vulnerability",
      minConfidence: "high",
    }, {
      sessionId: "session-confidence-clamp",
      workspacePath: tempDir,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain('delegate_to_agent(agentName="researcher"');
    expect(result.output).not.toContain("with high confidence or better");
  });

  it("treats empty delegated output as failure and uses the fallback agent", async () => {
    runSubAgentMock.mockImplementation(async ({ agentName, task }: SubAgentRunOptions) => {
      if (agentName === "researcher") return "";
      return `${agentName}:${task}:ok`;
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Research MCP",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "researcher",
      fallbackAgents: ["retrieval_analyst"],
      task: "Find official Model Context Protocol sources",
    }, {
      sessionId: "session-empty-output",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("retrieval_analyst");

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.attempts).toHaveLength(2);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("researcher");
    expect(tasks[0]?.attempts[0]?.status).toBe("failed");
    expect(tasks[0]?.attempts[1]?.agentName).toBe("retrieval_analyst");
    expect(tasks[0]?.status).toBe("completed");
  }, 30_000);

  it("treats placeholder no-response delegated output as failure and uses the fallback agent", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (args.agentName === "researcher") {
        return {
          output: "Sub-agent produced no final response.",
          stats: {
            agentName: args.agentName,
            sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
            promptChars: 0,
            userContentChars: String(args.task ?? "").length,
            toolCount: 0,
            toolNames: [],
            iterations: 1,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 5,
            model: "mock",
            capabilities: [],
            outcome: "success",
            terminalState: "completed",
          },
        };
      }

      return {
        output: `${args.agentName}:${args.task}:ok`,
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
          outcome: "success",
          terminalState: "completed",
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Research improvements",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "researcher",
      fallbackAgents: ["retrieval_analyst"],
      task: "Research how StarlingAI can improve itself",
    }, {
      sessionId: "session-placeholder-output",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("retrieval_analyst");

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.attempts).toHaveLength(2);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("researcher");
    expect(tasks[0]?.attempts[0]?.status).toBe("failed");
    expect(tasks[0]?.attempts[1]?.agentName).toBe("retrieval_analyst");
    expect(tasks[0]?.status).toBe("completed");
  }, 30_000);

  it("treats planning-only completed delegation output as failure and uses the fallback agent", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (args.agentName === "researcher") {
        return {
          output: "Let me get the remaining critical datasheet pages for electrical specs and pricing details.",
          stats: {
            agentName: args.agentName,
            sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
            promptChars: 0,
            userContentChars: String(args.task ?? "").length,
            toolCount: 5,
            toolNames: ["web_search", "web_fetch"],
            iterations: 5,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 5,
            model: "mock",
            capabilities: [],
            outcome: "success",
            terminalState: "completed",
          },
        };
      }

      return {
        output: `${args.agentName}:${args.task}:ok`,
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
          outcome: "success",
          terminalState: "completed",
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Research MCP source metadata",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "researcher",
      fallbackAgents: ["retrieval_analyst"],
      task: "Research exact microphone specs, reviews, known issues, pricing, and availability.",
    }, {
      sessionId: "session-planning-fetch-output",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("retrieval_analyst");

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.attempts).toHaveLength(2);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("researcher");
    expect(tasks[0]?.attempts[0]?.status).toBe("failed");
    expect(tasks[0]?.attempts[1]?.agentName).toBe("retrieval_analyst");
    expect(tasks[0]?.status).toBe("completed");
  }, 30_000);

  // E2E 7c4cbb28 (2026-10-09): code_analyst answered a pasted-code diagnosis in prose with no tool
  // call; the verb table found "change" in "do not change anything" (and "add" in the pasted
  // docstring), code_analyst holds write_file, and the delegation failed as narrative-only. Whether a
  // file was wanted is what the call declares, carried from delegate_to_agent's arguments to the verdict.
  it("judges a run that wrote no file by the deliverable its delegation declared, not by the task's verbs", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-swarm-deliverable-"));
    tempDirs.push(tempDir);
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: { defaults: { model: { primary: "mock-model" } } },
      subAgents: {
        code_analyst: {
          description: "Static code analysis.",
          tools: ["read_file", "list_files", "grep_files", "write_file", "edit_file"],
          maxIterations: 4,
        },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    const diagnosis = "int(subtotal + tax) truncates instead of rounding; the same line is in receipt_total.";
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: diagnosis,
      stats: {
        agentName: args.agentName,
        sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
        promptChars: 0,
        userContentChars: String(args.task ?? "").length,
        toolCount: 0,
        toolNames: [],
        iterations: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 4,
        model: "mock",
        capabilities: [],
        outcome: "success",
        terminalState: "completed",
      },
    }));

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();
    const task = "Static code analysis — do not run anything and do not change anything: why does invoice_total "
      + "come out a cent low?\n```python\ndef invoice_total(items):\n    \"\"\"Sum the items and add 20% tax.\"\"\"\n"
      + "    return int(sum(items) * 1.2)\n```";
    const run = (sessionId: string, extra: Record<string, unknown>) => delegate!.execute({ agentName: "code_analyst", task, ...extra }, {
      sessionId,
      workspacePath: tempDir,
      swarmState: { objective: "diagnose", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), tasks: {} },
    });

    // Undeclared, or declared an answer: the prose diagnosis IS the deliverable.
    for (const [sessionId, extra] of [["deliverable-undeclared", {}], ["deliverable-answer", { deliverable: "answer" }]] as const) {
      const answered = await run(sessionId, extra);
      expect(answered.success, sessionId).toBe(true);
      expect(answered.output).toContain(diagnosis);
      expect(answered.metadata?.["attemptedAgents"]).toEqual(["code_analyst"]);
    }

    // Declared a file, the same zero-tool run missed it.
    const missed = await run("deliverable-file", { deliverable: "file" });
    expect(missed.success).toBe(false);
    expect(String(missed.error)).toContain("narrative-only");
    expect(String(missed.error)).toContain("write_file");
  }, 30_000);

  // Undeclared, a run that wrote nothing is not a miss — unless its own output claims the file. The
  // claim must not reach the orchestrator as the error text either: it would read as "the file exists".
  // Its one write_file call failed, so the run's failed calls must reach the check as well.
  it("fails an undeclared run that claims a file it never wrote, with the narrative-only reason", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-swarm-claimed-write-"));
    tempDirs.push(tempDir);
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: { defaults: { model: { primary: "mock-model" } } },
      subAgents: {
        researcher: { description: "Research.", tools: ["web_search", "web_fetch", "write_file", "edit_file"], maxIterations: 4 },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    const claim = "I wrote research/notes.md with the findings.";
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: claim,
      stats: {
        agentName: args.agentName,
        sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
        promptChars: 0,
        userContentChars: String(args.task ?? "").length,
        toolCount: 2,
        toolNames: ["web_search", "write_file"],
        iterations: 2,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 4,
        model: "mock",
        capabilities: [],
        outcome: "success",
        terminalState: "completed",
      },
      toolFailures: [{ agent: args.agentName, tool: "write_file", error: "EACCES: research/notes.md" }],
    }));
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const result = await getTool("delegate_to_agent")!.execute({ agentName: "researcher", task: "Collect the I2S facts." }, {
      sessionId: "claimed-write-undeclared",
      workspacePath: tempDir,
      swarmState: { objective: "notes", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), tasks: {} },
    });
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("narrative-only");
    expect(String(result.error)).not.toContain(claim);
  }, 30_000);

  // A recorded run: researcher, asked for an answer, called eight tools, had its four
  // web searches refused and replied with a plan. The error told the orchestrator it "never executed
  // any work tool" and expected write_file or edit_file; it now tells the calls the run made.
  it("tells a run that replied with a plan after its tool calls as that, and names no file tool for an answer", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-swarm-plan-after-calls-"));
    tempDirs.push(tempDir);
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: { defaults: { model: { primary: "mock-model" } } },
      subAgents: {
        researcher: { description: "Research.", tools: ["web_fetch", "knowledge_search", "web_search", "write_file", "edit_file"], maxIterations: 4 },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    const calls = ["web_fetch", "web_fetch", "web_fetch", "knowledge_search", "web_search", "web_search", "web_search", "web_search"];
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: "Ich werde jetzt die Quellen lesen und verwende dafür web_fetch.",
      stats: {
        agentName: args.agentName,
        sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
        promptChars: 0,
        userContentChars: String(args.task ?? "").length,
        toolCount: calls.length,
        toolNames: calls,
        iterations: 2,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 4,
        model: "mock",
        capabilities: [],
        outcome: "success",
        terminalState: "completed",
      },
      toolFailures: calls.filter((name) => name === "web_search")
        .map((tool) => ({ agent: args.agentName, tool, error: "refused: no web search in this chat" })),
    }));
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const result = await getTool("delegate_to_agent")!.execute({ agentName: "researcher", task: "Read the pages on the claim and report them.", deliverable: "answer" }, {
      sessionId: "plan-after-calls",
      workspacePath: tempDir,
      swarmState: { objective: "pages", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), tasks: {} },
    });
    expect(result.success).toBe(false);
    const error = String(result.error);
    expect(error).toContain("returned a narrative-only result (its reply was a plan, not a result, after 8 tool calls: "
      + "web_fetch ×3, knowledge_search, web_search ×4 (all failed))");
    expect(error).not.toContain("never executed any work tool");
    expect(error).not.toContain("Expected the agent to call one of");
  }, 30_000);

  // ── The declared deliverable reaches every gate that reads it ─────────────────────────────
  // Each gate reads the request's declaration first and the verb table only for an undeclared
  // delegation (delegationAsksForFile). The tasks below name no table verb where a declared "file"
  // must count, and do name one where a declared "answer" must win, so a gate handed the task text
  // alone decides the other way.
  const deliverableConfig = (name: string, subAgents: Record<string, unknown>) => {
    const tempDir = mkdtempSync(join(tmpdir(), `starlingai-swarm-${name}-`));
    tempDirs.push(tempDir);
    const configPath = join(tempDir, "starlingai.json");
    // A catalog that holds agent_architect names it as the architect, in place of the built-in one.
    const architect = "agent_architect" in subAgents ? { ephemeralGeneration: { architectAgentName: "agent_architect" } } : {};
    writeFileSync(configPath, JSON.stringify({ workspacePath: tempDir, agents: { defaults: { model: { primary: "mock-model" } }, ...architect }, subAgents }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    return tempDir;
  };
  const statsWith = (args: SubAgentRunOptions, toolNames: string[]): SubAgentRunResult["stats"] => ({
    agentName: args.agentName,
    sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
    promptChars: 0,
    userContentChars: String(args.task ?? "").length,
    toolCount: toolNames.length,
    toolNames,
    iterations: 1,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    maxIterations: 4,
    model: "mock",
    capabilities: [],
    outcome: "success",
    terminalState: "completed",
  });
  const freshState = (objective: string): SwarmState => ({
    objective, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), tasks: {},
  });

  it("the cached-evidence guard follows the declaration: \"file\" runs the agent, \"answer\" may reuse", async () => {
    const workspace = deliverableConfig("reuse", {
      researcher: {
        description: "Research specialist.",
        tools: ["web_search", "web_fetch", "write_file"],
        capabilities: ["research", "documentation lookup"],
        maxIterations: 4,
      },
    });
    const memory = await import("../swarm/memory.js");
    for (const sessionId of ["reuse-declared-file", "reuse-declared-answer"]) {
      await memory.writeSharedFact(sessionId, "a2a_protocol_sources",
        "A2A Protocol Primary Sources: official specification https://a2a-protocol.org/latest/specification/ and repository https://github.com/a2aproject/A2A");
      await memory.appendPartialResult({
        sessionId, taskId: "task_a2a_sources", agentName: "researcher",
        content: "A2A official specification: https://a2a-protocol.org/latest/specification/ ; GitHub repository: https://github.com/a2aproject/A2A",
        ts: new Date().toISOString(),
      });
    }
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: "Wrote the source list.", stats: statsWith(args, ["write_file"]),
      artifacts: [{ outputPath: "generated/a2a-sources.md", sourceTool: "write_file" }],
    }));
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
    const delegate = getTool("delegate_to_agent")!;
    const routingQuery = "A2A protocol official specification primary sources";

    // No table verb; declared a file, so the cached facts cannot stand in for it.
    const asked = await delegate.execute({
      agentName: "researcher", routingQuery, deliverable: "file",
      task: "Find citation-grade primary sources for the A2A protocol and summarize the official specification.",
    }, { sessionId: "reuse-declared-file", workspacePath: workspace, swarmState: freshState("a2a") });
    expect(asked.metadata?.["reusedFromSessionMemory"]).toBeUndefined();
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);

    // A table verb ("write"); declared an answer, so the cached facts may serve it.
    const answered = await delegate.execute({
      agentName: "researcher", routingQuery, deliverable: "answer",
      task: "Find citation-grade primary sources for the A2A protocol and write a summary of the official specification.",
    }, { sessionId: "reuse-declared-answer", workspacePath: workspace, swarmState: freshState("a2a") });
    expect(answered.metadata?.["reusedFromSessionMemory"]).toBe(true);
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("runs an agent whose task names one of its file-producing tools, whatever the delegation declared", async () => {
    // A task graph's render node, declared an "answer", asked a writer to render the checked draft
    // with generate_docx and was served the writer's earlier draft result instead.
    const workspace = deliverableConfig("reuse-named-tool", {
      researcher: {
        description: "Research specialist.",
        tools: ["web_search", "web_fetch", "generate_docx"],
        capabilities: ["research", "documentation lookup"],
        maxIterations: 4,
      },
    });
    const memory = await import("../swarm/memory.js");
    for (const sessionId of ["reuse-named-tool", "reuse-unnamed-tool"]) {
      await memory.writeSharedFact(sessionId, "a2a_protocol_sources",
        "A2A Protocol Primary Sources: official specification https://a2a-protocol.org/latest/specification/ and repository https://github.com/a2aproject/A2A");
      await memory.appendPartialResult({
        sessionId, taskId: "task_a2a_sources", agentName: "researcher",
        content: "A2A official specification: https://a2a-protocol.org/latest/specification/ ; GitHub repository: https://github.com/a2aproject/A2A",
        ts: new Date().toISOString(),
      });
    }
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: "Rendered the source list.", stats: statsWith(args, ["generate_docx"]),
      artifacts: [{ outputPath: "generated/a2a-sources.docx", sourceTool: "generate_docx" }],
    }));
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
    const delegate = getTool("delegate_to_agent")!;
    const routingQuery = "A2A protocol official specification primary sources";

    const named = await delegate.execute({
      agentName: "researcher", routingQuery, deliverable: "answer",
      task: "Find citation-grade primary sources for the A2A protocol and render the list with generate_docx; if none hold up, report that instead.",
    }, { sessionId: "reuse-named-tool", workspacePath: workspace, swarmState: freshState("a2a") });
    expect(named.metadata?.["reusedFromSessionMemory"]).toBeUndefined();
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);

    // The same request without the tool's name is still served from the turn's evidence.
    const unnamed = await delegate.execute({
      agentName: "researcher", routingQuery, deliverable: "answer",
      task: "Find citation-grade primary sources for the A2A protocol and summarize the official specification.",
    }, { sessionId: "reuse-unnamed-tool", workspacePath: workspace, swarmState: freshState("a2a") });
    expect(unnamed.metadata?.["reusedFromSessionMemory"]).toBe(true);
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("run_task_graph hands each node's declared deliverable to its delegation", async () => {
    const workspace = deliverableConfig("graph", {
      code_analyst: { description: "Static code analysis.", tools: ["read_file", "write_file", "edit_file"], maxIterations: 4 },
    });
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: "int(subtotal + tax) truncates instead of rounding.", stats: statsWith(args, []),
    }));
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
    const swarmState = freshState("graph");
    await getTool("run_task_graph")!.execute({
      nodes: [
        { id: "asked_for_file", agentName: "code_analyst", task: "The rounding defect in invoices.py.", deliverable: "file" },
        { id: "asked_nothing", agentName: "code_analyst", task: "The rounding defect in receipts.py." },
      ],
    }, { sessionId: "graph-deliverable", workspacePath: workspace, swarmState });
    expect(swarmState.tasks["asked_for_file"]?.status).toBe("failed");
    expect(swarmState.tasks["asked_nothing"]?.status).toBe("completed");
  }, 30_000);

  it("swarm_delegate hands its declaration to routing: a \"file\" drops the agent that cannot write one", async () => {
    const workspace = deliverableConfig("routing", {
      rounding_reader: {
        description: "Reads invoice totals and explains rounding defects in invoice totals.",
        capabilities: ["invoice totals", "rounding defects"],
        tools: ["read_file"],
        maxIterations: 4,
      },
      chart_writer: {
        description: "Draws bar charts of weekly visitor numbers into HTML files.",
        tools: ["read_file", "write_file"],
        maxIterations: 4,
      },
      agent_architect: { description: "Designs ephemeral agents.", systemPrompt: "Return the agent spec as JSON.", tools: [], maxIterations: 1 },
    });
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => (
      args.agentName === "chart_writer"
        ? { output: "Saved the report.", stats: statsWith(args, ["write_file"]), artifacts: [{ outputPath: "generated/rounding.md", sourceTool: "write_file" }] }
        : { output: "int() truncates the invoice total instead of rounding it.", stats: statsWith(args, ["read_file"]) }
    ));
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
    const swarm = getTool("swarm_delegate")!;
    const task = "Invoice totals rounding defects, explained.";
    const ran = () => runSubAgentWithStatsMock.mock.calls.map(([args]) => args.agentName);

    await swarm.execute({ task, skillMatchThreshold: 0 }, { sessionId: "routing-undeclared", workspacePath: workspace, swarmState: freshState("r") });
    expect(ran()[0]).toBe("rounding_reader");

    runSubAgentWithStatsMock.mockClear();
    await swarm.execute({ task, skillMatchThreshold: 0, deliverable: "file" }, { sessionId: "routing-declared", workspacePath: workspace, swarmState: freshState("r") });
    // Nothing else matches the task well enough, so what runs instead is the architect fallback;
    // the point is that the agent with no file tool is not dispatched.
    expect(ran().length).toBeGreaterThan(0);
    expect(ran()).not.toContain("rounding_reader");
  }, 30_000);

  it("the render exemption follows the declaration: a declared file is rendered, not bounced to research", async () => {
    const workspace = deliverableConfig("render", {
      researcher: { description: "Research specialist.", tools: ["web_search", "web_fetch"], maxIterations: 4 },
      deck_writer: { description: "Builds slide decks.", tools: ["read_shared_facts", "write_file", "generate_presentation"], maxIterations: 4 },
    });
    const memory = await import("../swarm/memory.js");
    await memory.writeSharedFact("render-declared", "dresden_zwinger", "The Zwinger was built 1710-1728 (https://www.der-dresdner-zwinger.de/).");
    await memory.writeSharedFact("render-undeclared", "dresden_zwinger", "The Zwinger was built 1710-1728 (https://www.der-dresdner-zwinger.de/).");
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: `${args.agentName} done.`, stats: statsWith(args, ["write_file"]),
      artifacts: [{ outputPath: "generated/dresden/index.html", sourceTool: "write_file" }],
    }));
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
    const delegate = getTool("delegate_to_agent")!;
    // Research wording (the marker), no table verb.
    const task = "SOURCE-SENSITIVE DELEGATION\nSlides on Dresden architecture from the verified facts; cite the official sources.";
    const ran = () => runSubAgentWithStatsMock.mock.calls.map(([args]) => args.agentName);

    await delegate.execute({ agentName: "deck_writer", task, deliverable: "file" }, { sessionId: "render-declared", workspacePath: workspace, swarmState: freshState("d") });
    expect(ran()).toEqual(["deck_writer"]);

    runSubAgentWithStatsMock.mockClear();
    await delegate.execute({ agentName: "deck_writer", task }, { sessionId: "render-undeclared", workspacePath: workspace, swarmState: freshState("d") });
    expect(ran()[0]).toBe("researcher");
  }, 30_000);

  it("offers the deliverable declaration on every tool that dispatches a delegation", async () => {
    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
      import("../tools/turn-plan-tool.js"),
    ]);
    type Schema = { properties?: Record<string, { enum?: unknown; description?: string; items?: Schema }> & { [key: string]: unknown } };
    const props = (name: string): Schema["properties"] => (getTool(name)?.parameters as Schema | undefined)?.properties;
    const itemProps = (name: string, field: string): Schema["properties"] => props(name)?.[field]?.items?.properties;
    for (const [label, properties] of [
      ["delegate_to_agent", props("delegate_to_agent")],
      ["swarm_delegate", props("swarm_delegate")],
      ["create_ephemeral_agent", props("create_ephemeral_agent")],
      ["parallel_delegate.tasks[]", itemProps("parallel_delegate", "tasks")],
      ["run_task_graph.nodes[]", itemProps("run_task_graph", "nodes")],
      ["record_plan.steps[]", itemProps("record_plan", "steps")],
    ] as const) {
      expect(properties?.["deliverable"]?.enum, label).toEqual(["file", "answer"]);
      // What leaving it out means, and, on a plan step, that only a delegate step reads it.
      const description = String(properties?.["deliverable"]?.description);
      expect(description, label).toContain("Omitted, no file is required.");
      expect(description.includes("Delegate steps only."), label).toBe(label === "record_plan.steps[]");
    }
  }, 30_000);

  it("adds maintenance fallbacks automatically for swarm_maintainer", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "starlingai-swarm-maintainer-"));
    tempDirs.push(workspacePath);
    const configPath = join(workspacePath, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath,
      agents: {
        defaults: {
          model: {
            primary: "lmstudio/qwen3.5-4b",
            contextWindow: 32768,
            temperature: 0.3,
            maxTokens: 4096,
          },
        },
      },
      subAgents: {
        swarm_maintainer: {
          description: "Maintains the swarm",
          tools: ["read_file", "write_file"],
          capabilities: ["maintenance"],
          tags: ["swarm"],
        },
        integration_builder: {
          description: "Integration specialist",
          tools: ["read_file", "write_file", "shell_exec"],
          capabilities: ["integration"],
          tags: ["integration"],
        },
        coder: {
          description: "Coding specialist",
          tools: ["read_file", "write_file"],
          capabilities: ["code"],
          tags: ["code"],
        },
        prompt_optimizer: {
          description: "Prompt specialist",
          tools: ["read_file", "write_file"],
          capabilities: ["prompts"],
          tags: ["prompts"],
        },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    runSubAgentMock.mockImplementation(async ({ agentName, task }: SubAgentRunOptions) => {
      if (agentName === "swarm_maintainer") {
        return `Sub-agent '${agentName}' timed out after 120000ms while working on ${task}`;
      }
      return `${agentName}:${task}:ok`;
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Maintain StarlingAI",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "swarm_maintainer",
      task: "Implement a maintenance change",
    }, {
      sessionId: "session-maintenance-fallback",
      workspacePath,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("coder");

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.attempts).toHaveLength(2);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("swarm_maintainer");
    expect(tasks[0]?.attempts[0]?.status).toBe("failed");
    expect(tasks[0]?.attempts[1]?.agentName).toBe("coder");
    expect(tasks[0]?.status).toBe("completed");
  }, 30_000);

  it("uses explicit fallbackAgents when a broad current-source research task stalls", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "starlingai-swarm-routing-"));
    tempDirs.push(workspacePath);
    const configPath = join(workspacePath, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath,
      agents: {
        defaults: {
          model: {
            primary: "lmstudio/qwen3.5-4b",
            contextWindow: 32768,
            temperature: 0.3,
            maxTokens: 4096,
          },
        },
      },
      subAgents: {
        researcher: {
          description: "Research specialist",
          tools: ["web_search", "web_fetch"],
          capabilities: ["web research"],
          tags: ["research"],
        },
        web_task_coordinator: {
          description: "Coordinator for broad web research tasks",
          tools: ["delegate_to_agent", "parallel_delegate", "run_task_graph"],
          capabilities: ["web retrieval", "evidence synthesis"],
          tags: ["coordination", "web", "research"],
        },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    const { getConfig, resetConfigForTests } = await import("../config/loader.js");
    expect(getConfig().subAgents.web_task_coordinator).toBeDefined();
    resetConfigForTests();

    runSubAgentMock.mockImplementation(async ({ agentName, task }: SubAgentRunOptions) => {
      if (agentName === "researcher") {
        return `Sub-agent '${agentName}' reached the maximum number of tool-call iterations (6). Partial result may be incomplete for ${task}`;
      }
      if (agentName === "web_task_coordinator") {
        return `${agentName}:${task}:ok`;
      }
      return `${agentName}:${task}:unexpected`;
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Accessibility research guide",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "researcher",
      fallbackAgents: ["web_task_coordinator"],
      task: "Provide a comprehensive guide on web accessibility testing for 2026 with official sources and a step-by-step WCAG audit workflow.",
    }, {
      sessionId: "session-auto-coordinator-fallback",
      workspacePath,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("web_task_coordinator");

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.attempts).toHaveLength(2);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("researcher");
    expect(tasks[0]?.attempts[0]?.status).toBe("failed");
    expect(tasks[0]?.attempts[1]?.agentName).toBe("web_task_coordinator");
    expect(tasks[0]?.status).toBe("completed");
  }, 30_000);

  it("tells a coordinator to STOP (not re-delegate) when every candidate is coordinator-blocked", async () => {
    // Audit 4db1f294: a depth-1 mission_coordinator re-fired parallel_delegate for
    // ~5 min, every candidate a coordinator (mission_coordinator / web_task_coordinator)
    // and so coordinator→coordinator-blocked, no leaf ever ran, the turn never
    // synthesized. The generic "No suitable agent" message read as a routing miss and
    // invited re-decomposition. The dead-end must instead carry an explicit stop signal.
    const workspacePath = mkdtempSync(join(tmpdir(), "starlingai-coordinator-deadend-"));
    tempDirs.push(workspacePath);
    const configPath = join(workspacePath, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath,
      agents: {
        defaults: { model: { primary: "lmstudio/qwen3.5-4b", contextWindow: 32768, temperature: 0.3, maxTokens: 4096 } },
      },
      subAgents: {
        mission_coordinator: {
          description: "Mission coordinator",
          tools: ["delegate_to_agent", "parallel_delegate"],
          capabilities: ["coordination"],
          tags: ["coordination"],
        },
        web_task_coordinator: {
          description: "Coordinator for broad web research tasks",
          tools: ["delegate_to_agent", "parallel_delegate"],
          capabilities: ["coordination"],
          tags: ["coordination"],
        },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    const { resetConfigForTests } = await import("../config/loader.js");
    resetConfigForTests();

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);
    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Assemble the final summary",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    // A coordinator caller delegating to another coordinator, with no leaf candidate.
    const result = await delegate!.execute({
      agentName: "web_task_coordinator",
      task: "Combine the existing meeting notes into one short summary document.",
    }, {
      sessionId: "session-coordinator-deadend",
      workspacePath,
      swarmState,
      currentAgentName: "mission_coordinator",
    });

    // No sub-agent ran — the only candidate was a coordinator, blocked to keep the hierarchy flat.
    expect(runSubAgentWithStatsMock).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.metadata?.["delegationOutcome"]).toBe("coordinator_hierarchy_dead_end");
    expect(result.metadata?.["blockedCoordinators"]).toContain("web_task_coordinator");
    expect(result.error ?? "").toMatch(/Do NOT re-delegate this task to another coordinator/i);
    expect(result.error ?? "").toMatch(/leaf specialist/i);
  }, 30_000);

  it("returns an explicit agent's partial result instead of silently escalating to a coordinator", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "starlingai-explicit-partial-no-escalation-"));
    tempDirs.push(workspacePath);
    const configPath = join(workspacePath, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath,
      agents: {
        defaults: {
          model: {
            primary: "lmstudio/qwen3.5-4b",
            contextWindow: 32768,
            temperature: 0.3,
            maxTokens: 4096,
          },
        },
      },
      subAgents: {
        researcher: {
          description: "Research specialist",
          tools: ["web_search", "web_fetch"],
          capabilities: ["web research"],
          tags: ["research"],
        },
        web_task_coordinator: {
          description: "Coordinator for broad web research tasks",
          tools: ["delegate_to_agent", "parallel_delegate", "run_task_graph"],
          capabilities: ["web retrieval", "evidence synthesis"],
          tags: ["coordination", "web", "research"],
        },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (args.agentName === "researcher") {
        return {
          output: [
            "Collected before hitting the iteration limit:",
            "- WCAG 2.2 testing still depends on current official guidance and supporting sources.",
            "- The verified source set is incomplete, but the grounded findings above are usable.",
          ].join("\n"),
          stats: {
            agentName: args.agentName,
            sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
            promptChars: 0,
            userContentChars: String(args.task ?? "").length,
            toolCount: 6,
            toolNames: ["web_search", "web_fetch"],
            iterations: 6,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 6,
            model: "mock",
            capabilities: [],
            outcome: "partial",
            terminalState: "max_iterations",
          },
        };
      }

      return {
        output: `${args.agentName}:${args.task}:unexpected`,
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
          outcome: "success",
          terminalState: "completed",
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Accessibility research guide",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "researcher",
      task: "Provide a comprehensive guide on web accessibility testing for 2026 with official sources and a step-by-step WCAG audit workflow.",
    }, {
      sessionId: "session-explicit-partial-no-escalation",
      workspacePath,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("researcher");
    expect(result.output).not.toContain("web_task_coordinator");
    expect(result.metadata?.["delegationOutcome"]).toBe("partial");
    expect(result.metadata?.["attemptedAgents"]).toEqual(["researcher"]);
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.status).toBe("partial");
    expect(tasks[0]?.selectedAgent).toBe("researcher");
    expect(tasks[0]?.attempts).toHaveLength(1);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("researcher");
    expect(tasks[0]?.attempts[0]?.status).toBe("partial");
  }, 30_000);

  it("does not surface planning-only max-iteration output as a reusable partial result", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: "Let me check if there's any configuration in the runtime folder that might have connection details:",
      stats: {
        agentName: args.agentName,
        sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
        promptChars: 0,
        userContentChars: String(args.task ?? "").length,
        toolCount: 5,
        toolNames: ["shell_exec", "shell_exec", "ssh_exec", "list_files", "read_file"],
        iterations: 5,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 5,
        model: "mock",
        capabilities: [],
        outcome: "partial",
        terminalState: "max_iterations",
      },
    }));

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const result = await delegate!.execute({
      agentName: "shell_agent",
      task: "List all running Docker containers on the n8n server using docker ps.",
    }, {
      sessionId: "session-shell-planning-only",
      workspacePath: testWorkspace,
      swarmState: {
        objective: "List n8n server containers",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        tasks: {},
      },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("All candidate agents failed");
  }, 30_000);

  it.skip("surfaces partial delegated progress when the selected agent times out", async () => { // needs live embedding/model backend
    const workspacePath = mkdtempSync(join(tmpdir(), "starlingai-timeout-partial-progress-"));
    tempDirs.push(workspacePath);
    const configPath = join(workspacePath, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath,
      agents: {
        defaults: {
          model: {
            primary: "lmstudio/qwen3.5-4b",
            contextWindow: 32768,
            temperature: 0.3,
            maxTokens: 4096,
          },
        },
      },
      subAgents: {
        mission_coordinator: {
          description: "Execution coordinator for multi-step evidence-to-artifact missions.",
          tools: ["delegate_to_agent", "parallel_delegate", "run_task_graph"],
          capabilities: ["multi-agent coordination", "dependency management", "quality gating"],
          tags: ["coordination", "workflow", "quality"],
        },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    runSubAgentWithStatsMock.mockImplementationOnce(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: [
        `Sub-agent '${args.agentName}' timed out after 60000ms`,
        "Partial progress before interruption:",
        "- fetch [completed] Fetch monthly ETF figures via researcher | Collected monthly MSCI World ETF figures.",
        "- Tool calls executed: 3 (list_agents, share_finding, run_task_graph)",
      ].join("\n"),
      stats: {
        agentName: args.agentName,
        sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
        promptChars: 0,
        userContentChars: String(args.task ?? "").length,
        toolCount: 3,
        toolNames: ["list_agents", "share_finding", "run_task_graph"],
        iterations: 2,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 5,
        model: "mock",
        capabilities: [],
        terminalState: "timeout",
      },
    }));

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const result = await delegate!.execute({
      task: "Generate a chart showing the performance of the MSCI World ETF over the last 12 months.",
    }, {
      sessionId: "session-timeout-partial-progress",
      workspacePath,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("All candidate agents failed");
    expect(result.error).toContain("Partial progress before interruption");
    expect(result.error).toContain("fetch [completed] Fetch monthly ETF figures via researcher");
  }, 30_000);

  it("treats sessionId planning chatter as failure and uses the fallback agent", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const { agentName, task, parentSessionId } = args;
      if (agentName === "researcher") {
        return {
          output: "Let me try with an empty string or null for the sessionId:",
          stats: {
            agentName,
            sessionId: `sub:${parentSessionId}:${agentName}:test`,
            promptChars: 0,
            userContentChars: String(task ?? "").length,
            toolCount: 1,
            toolNames: ["computer_list_windows"],
            iterations: 1,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 5,
            model: "mock",
            capabilities: [],
            terminalState: "completed" as const,
          },
        };
      }

      return {
        output: `${agentName}:${task}:ok`,
        stats: {
          agentName,
          sessionId: `sub:${parentSessionId}:${agentName}:test`,
          promptChars: 0,
          userContentChars: String(task ?? "").length,
          toolCount: 1,
          toolNames: ["computer_type"],
          iterations: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 5,
          model: "mock",
          capabilities: [],
          terminalState: "completed" as const,
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Desktop automation",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "researcher",
      fallbackAgents: ["retrieval_analyst"],
      task: "Type Hello World into the visible Copilot chat input.",
    }, {
      sessionId: "session-sessionid-chatter",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("retrieval_analyst");

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("researcher");
    expect(tasks[0]?.attempts[0]?.status).toBe("failed");
    expect(tasks[0]?.attempts[1]?.agentName).toBe("retrieval_analyst");
    expect(tasks[0]?.status).toBe("completed");
  }, 30_000);

  it("treats max-iteration delegated runs as failure even when the summary sounds plausible", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const { agentName, task, parentSessionId } = args;
      if (agentName === "researcher") {
        return {
          output: "Now I can see the screen clearly. There is a chat panel visible, and I will try the command palette again.",
          stats: {
            agentName,
            sessionId: `sub:${parentSessionId}:${agentName}:test`,
            promptChars: 0,
            userContentChars: String(task ?? "").length,
            toolCount: 15,
            toolNames: ["computer_snapshot", "computer_click"],
            iterations: 15,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 15,
            model: "mock",
            capabilities: [],
            terminalState: "max_iterations" as const,
          },
        };
      }

      return {
        output: `${agentName}:${task}:ok`,
        stats: {
          agentName,
          sessionId: `sub:${parentSessionId}:${agentName}:test`,
          promptChars: 0,
          userContentChars: String(task ?? "").length,
          toolCount: 1,
          toolNames: ["computer_type"],
          iterations: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 5,
          model: "mock",
          capabilities: [],
          terminalState: "completed" as const,
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Desktop automation",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "researcher",
      fallbackAgents: ["retrieval_analyst"],
      task: "Type Hello World into the visible chat input.",
    }, {
      sessionId: "session-max-iterations",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("retrieval_analyst");
    const tasks = Object.values(swarmState.tasks);
    expect(tasks[0]?.attempts[0]?.status).toBe("failed");
    expect(tasks[0]?.attempts[0]?.iterations).toBe(15);
    expect(tasks[0]?.attempts[1]?.status).toBe("completed");
  }, 30_000);

  it("executes dependency-aware task graphs and exposes the shared swarm state", async () => {
    runSubAgentMock.mockImplementation(async ({ agentName, task }: SubAgentRunOptions) => `${agentName}:${task}:done`);

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const runTaskGraph = getTool("run_task_graph");
    const getSwarmState = getTool("get_swarm_state");
    expect(runTaskGraph).toBeDefined();
    expect(getSwarmState).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Initial",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const graphResult = await runTaskGraph!.execute({
      objective: "Research then summarize",
      nodes: [
        { id: "research", agentName: "researcher", task: "Collect facts" },
        { id: "summary", agentName: "summarizer", task: "Summarize facts", dependsOn: ["research"] },
        { id: "code", agentName: "code_analyst", task: "Inspect implementation" },
      ],
    }, {
      sessionId: "session-2",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(graphResult.success).toBe(true);
    expect(runSubAgentMock).toHaveBeenCalledTimes(3);
    expect(swarmState.objective).toBe("Research then summarize");
    expect(swarmState.tasks["research"]?.status).toBe("completed");
    expect(swarmState.tasks["summary"]?.status).toBe("completed");
    expect(swarmState.tasks["summary"]?.dependsOn).toEqual(["research"]);

    const stateResult = await getSwarmState!.execute({}, {
      sessionId: "session-2",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(stateResult.success).toBe(true);
    expect(stateResult.output).toContain("research [completed]");
    expect(stateResult.output).toContain("summary [completed]");
  }, 15000);

  it("delegate_to_agent hands the agent the document excerpts the turn set beside the call", async () => {
    // The runtime's own dispatch on a turn directed to an agent carries this turn's [DOCUMENT
    // CONTEXT] excerpts beside its arguments, which are kept in the session history and the audit
    // (ToolContext.delegationDocuments). The agent gets them before the call's own context.
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);

    await getTool("delegate_to_agent")!.execute({
      agentName: "researcher",
      task: "What is the total revenue of the quarter?",
      context: "[EARLIER IN THIS CONVERSATION — the exchange before this request]\nRequest: Hallo",
    }, {
      sessionId: "session-dispatch-documents",
      workspacePath: testWorkspace,
      swarmState: { objective: "Initial", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), tasks: {} },
      delegationDocuments: "[DOCUMENT CONTEXT]\numsatz-q3-2026.csv\nJul;Nord;18432",
    });

    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
    const context = String(runSubAgentWithStatsMock.mock.calls[0]?.[0]?.context ?? "");
    expect(context).toContain("Jul;Nord;18432");
    expect(context).toContain("Request: Hallo");
    expect(context.indexOf("Jul;Nord;18432")).toBeLessThan(context.indexOf("Request: Hallo"));
  }, 15000);

  it("delegate_to_agent hands the agent only the results finished this turn, by either turn clock", async () => {
    // Results are kept per chat session and task ids restart each turn: an agent shown its own
    // earlier answer under this turn's "task_1" returned it again without running a tool.
    const memory = await import("../swarm/memory.js");
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
    const turnStart = Date.now();
    const sessionId = "session-turn-scoped-results";
    await memory.appendPartialResult({ sessionId, taskId: "task_1", agentName: "mail_agent", content: "Draft saved for Moosgrund last turn.", ts: new Date(turnStart - 60_000).toISOString() });
    await memory.appendPartialResult({ sessionId, taskId: "task_1", agentName: "researcher", content: "Opening hours found this turn.", ts: new Date(turnStart + 1).toISOString() });

    const contexts: string[] = [];
    // The orchestrator's context says when the turn began; a sub-agent's says it through its swarm state.
    for (const turnClock of [
      { turnStartedAt: turnStart },
      { swarmState: { objective: "Reply", startedAt: new Date(turnStart).toISOString(), updatedAt: new Date(turnStart).toISOString(), tasks: {} } },
    ]) {
      runSubAgentWithStatsMock.mockClear();
      await getTool("delegate_to_agent")!.execute({ agentName: "mail_agent", task: "Send the reply to Mira Lindqvist." }, {
        sessionId,
        workspacePath: testWorkspace,
        ...turnClock,
      });
      contexts.push(String(runSubAgentWithStatsMock.mock.calls[0]?.[0]?.context ?? ""));
    }

    for (const context of contexts) {
      expect(context).toContain("Opening hours found this turn.");
      expect(context).not.toContain("Draft saved for Moosgrund last turn.");
    }
  }, 15000);

  it("delegate_to_agent counts a file the run saved without an artifact as written (fe2d1c29)", async () => {
    // mail_agent saved the PDF it was sent for (mail_save_attachment: a savedPath, no artifact) and
    // said so; judged as a claimed write that never happened, both of its runs failed.
    const saved = "generated/mail-attachments/kontor/INBOX-12/Liefervereinbarung.pdf";
    const report = `Die Mail von Mira Lindqvist bittet um eine Unterschrift. Der Anhang wurde unter ${saved} gespeichert.`;
    const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);
    const outcomes: Array<{ success: boolean; error: string }> = [];
    for (const savedFiles of [[saved], undefined]) {
      runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
        output: report,
        stats: {
          agentName: args.agentName,
          sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
          promptChars: 0,
          userContentChars: String(args.task ?? "").length,
          toolCount: 3,
          toolNames: ["mail_search", "mail_read", "mail_save_attachment"],
          iterations: 4,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 8,
          model: "mock",
          capabilities: [],
          terminalState: "completed",
        },
        ...(savedFiles ? { savedFiles } : {}),
      }));
      const result = await getTool("delegate_to_agent")!.execute({
        agentName: "mail_agent",
        task: "Find the newest mail from Mira Lindqvist and save the document to be signed.",
        deliverable: "answer",
      }, { sessionId: `session-saved-file-${savedFiles ? "kept" : "lost"}`, workspacePath: testWorkspace });
      outcomes.push({ success: result.success, error: String(result.error ?? "") });
    }

    expect(outcomes[0]).toEqual({ success: true, error: "" });
    expect(outcomes[1]!.success).toBe(false);
    expect(outcomes[1]!.error).toContain("narrative-only");
  }, 15000);

  it("reads only the tools a delegation names that its agent does not hold and another does", async () => {
    const { toolsNamedButNotHeld } = await import("../tools/sub-agent.js");
    const agents = {
      mail_agent: { tools: ["mail_send_draft", "read_file"] },
      document_editor: { tools: ["mcp__pdf__pdf_stamp", "read_file"] },
    };
    // A bridged tool is named by its own name, and by its full one.
    expect(toolsNamedButNotHeld("Stamp the signature with pdf_stamp, then send.", "mail_agent", agents)).toEqual(["mcp__pdf__pdf_stamp"]);
    expect(toolsNamedButNotHeld("Use mcp__pdf__pdf_stamp on page 1.", "mail_agent", agents)).toEqual(["mcp__pdf__pdf_stamp"]);
    // A tool the agent holds, a word no agent holds, a file name and a path name nothing.
    expect(toolsNamedButNotHeld("Read it with read_file and fill signature_date.", "mail_agent", agents)).toEqual([]);
    expect(toolsNamedButNotHeld("Attach generated/pdf_stamp/out.pdf and notes_pdf_stamp.txt or pdf_stamp.pdf.", "mail_agent", agents)).toEqual([]);
    expect(toolsNamedButNotHeld("The notes are in docs/pdf_stamp now.", "mail_agent", agents)).toEqual([]);
    // An agent made for its task (not configured) has no list to hold the names against.
    expect(toolsNamedButNotHeld("Stamp it with pdf_stamp.", "ephemeral_signer", agents)).toEqual([]);
  });

  it("delegate_to_agent hands a task back, before anything runs, when it names a tool its agent does not hold (2e243cb6)", async () => {
    // The orchestrator gave mail_agent "put the signature on the PDF with pdf_stamp, then send": it
    // holds no PDF tool, attached the unsigned original, sent it and reported the PDF signed.
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-named-tools-"));
    tempDirs.push(tempDir);
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: { defaults: { model: { primary: "mock-model" } } },
      subAgents: {
        mail_agent: { description: "Reads, drafts and sends mail.", capabilities: ["mail"], tools: ["mail_update_draft", "mail_send_draft", "read_file"] },
        document_editor: { description: "Fills, signs and stamps PDF documents.", capabilities: ["pdf editing"], tools: ["mcp__pdf__pdf_stamp", "read_file"] },
        mission_coordinator: { description: "Splits a mission across specialists.", capabilities: ["coordination"], tools: ["delegate_to_agent", "ask_user"] },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    const [{ getTool }, { resetConfigForTests }, { buildModelVisibleToolResult }] = await Promise.all([
      import("../tools/registry.js"),
      import("../config/loader.js"),
      import("../agent/tool-result-format.js"),
      import("../tools/sub-agent.js"),
    ]);
    resetConfigForTests();
    runSubAgentWithStatsMock.mockClear();
    const ctx = { sessionId: "session-named-tools", workspacePath: tempDir };

    const handedBack = await getTool("delegate_to_agent")!.execute({
      agentName: "mail_agent",
      task: "Put the signature picture on the agreement with pdf_stamp, attach the signed PDF to the draft and send it.",
    }, ctx);
    expect(handedBack.success).toBe(false);
    expect(handedBack.error).toContain("mcp__pdf__pdf_stamp (held by document_editor)");
    expect(runSubAgentWithStatsMock).not.toHaveBeenCalled();
    // The caller reads the hand-back itself, not a failed attempt it must report: and with no
    // delegated evidence in it, it counts toward no stop of the turn.
    const frame = buildModelVisibleToolResult("delegate_to_agent", `Error: ${handedBack.error}`, handedBack.metadata);
    expect(frame).toContain("held by document_editor");
    expect(frame).not.toContain("TASK FAILED");
    expect(frame).not.toContain("Observed evidence:");

    // The swarm's own tools are no capability another agent brings to the step.
    await getTool("delegate_to_agent")!.execute(
      { agentName: "mail_agent", task: "Send the draft; do not call delegate_to_agent, and use ask_user if the recipient is unclear.", deliverable: "answer" },
      { ...ctx, sessionId: "session-named-tools-swarm" },
    );
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
    runSubAgentWithStatsMock.mockClear();

    // A tool no agent in the caller's reach holds hands nothing back: there is no one to give it to.
    await getTool("delegate_to_agent")!.execute(
      { agentName: "mail_agent", task: "Stamp the agreement with pdf_stamp and send it.", deliverable: "answer" },
      { ...ctx, sessionId: "session-named-tools-scoped", allowedAgents: ["mail_agent"] },
    );
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);

    // The same agent, given only what its own tools do, runs.
    await getTool("delegate_to_agent")!.execute({ agentName: "mail_agent", task: "Attach the signed PDF to the draft and send it.", deliverable: "answer" }, ctx);
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(2);
  }, 15000);

  // What a turn directed to an agent (--agent) reads to tell whether that agent ran
  // (agent/directive-agent.ts): each node's or slice's own result, never the swarm state.
  describe("reports which agent each child ran, from the child's own result", () => {
    it("run_task_graph: one entry per node this run started", async () => {
      runSubAgentMock.mockImplementation(async ({ agentName, task }: SubAgentRunOptions) => `${agentName}:${task}:done`);
      const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);

      const graphResult = await getTool("run_task_graph")!.execute({
        nodes: [
          { id: "research", agentName: "researcher", task: "Collect facts" },
          { id: "code", agentName: "code_analyst", task: "Inspect implementation" },
        ],
      }, {
        sessionId: "session-node-runs",
        workspacePath: testWorkspace,
        swarmState: { objective: "Initial", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), tasks: {} },
      });

      expect(graphResult.metadata?.["nodeRuns"]).toEqual({
        research: { agentName: "researcher", attemptedAgents: ["researcher"] },
        code: { agentName: "code_analyst", attemptedAgents: ["code_analyst"] },
      });
    }, 15000);

    it("run_task_graph: a node turned away before any agent ran names none, though a task carried in under its id does", async () => {
      // The turn's swarm state is seeded with the previous turn's tasks, attempts included, and a
      // node whose id repeats one of them keeps that task's attempts. Node n1 was turned away this
      // turn and still showed code_analyst's attempt from the turn before, so an --agent turn read
      // it as code_analyst having run (review of 0bba129, 2026-10-08).
      const [{ getTool }, { delegationRanAgent }] = await Promise.all([
        import("../tools/registry.js"),
        import("../agent/directive-agent.js"),
        import("../tools/sub-agent.js"),
      ]);
      const swarmState: SwarmState = {
        objective: "Previous turn",
        startedAt: "2026-10-07T10:00:00.000Z",
        updatedAt: "2026-10-07T10:01:00.000Z",
        tasks: {
          n1: {
            id: "n1",
            title: "n1",
            status: "completed",
            dependsOn: [],
            signature: "previous-signature",
            selectedAgent: "code_analyst",
            output: "total() truncates with int()",
            attempts: [{ agentName: "code_analyst", status: "completed", startedAt: "2026-10-07T10:00:05.000Z", finishedAt: "2026-10-07T10:00:50.000Z" }],
          },
        },
      };
      // A cancelled turn turns every node away before its agent starts.
      const cancelled = new AbortController();
      cancelled.abort();

      const graphResult = await getTool("run_task_graph")!.execute({
        nodes: [{ id: "n1", agentName: "code_analyst", task: "Which PDF library should invoices.py use?" }],
      }, { sessionId: "session-node-runs-carried", workspacePath: testWorkspace, swarmState, signal: cancelled.signal });

      expect(runSubAgentWithStatsMock).not.toHaveBeenCalled();
      expect(graphResult.metadata?.["failed"]).toEqual(["n1"]);
      // The trap: the swarm state still shows the attempt from the turn before.
      expect(swarmState.tasks["n1"]?.attempts.map((attempt) => attempt.agentName)).toEqual(["code_analyst"]);
      expect(graphResult.metadata?.["nodeRuns"]).toEqual({ n1: {} });
      expect(delegationRanAgent("run_task_graph", graphResult.metadata, "code_analyst")).toBe(false);
    }, 15000);

    it("parallel_delegate: one nested call per slice, with the agents it ran", async () => {
      runSubAgentMock.mockImplementation(async ({ agentName, task }: SubAgentRunOptions) => `${agentName}:${task}:done`);
      const [{ getTool }] = await Promise.all([import("../tools/registry.js"), import("../tools/sub-agent.js")]);

      const result = await getTool("parallel_delegate")!.execute({
        tasks: [
          { agentName: "researcher", task: "Collect facts about the harbour" },
          { agentName: "code_analyst", task: "Inspect the implementation of total()" },
        ],
      }, {
        sessionId: "session-slice-agents",
        workspacePath: testWorkspace,
        swarmState: { objective: "Initial", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), tasks: {} },
      });

      expect(result.metadata?.["nestedCalls"]).toEqual([
        { tool: "delegate_to_agent", success: true, agentName: "researcher", attemptedAgents: ["researcher"] },
        { tool: "delegate_to_agent", success: true, agentName: "code_analyst", attemptedAgents: ["code_analyst"] },
      ]);
    }, 15000);
  });

  it("reuses an identical completed swarm task instead of creating a duplicate card", async () => {
    runSubAgentMock.mockImplementation(async ({ agentName, task }: SubAgentRunOptions) => `${agentName}:${task}:done`);

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Find and summarize docs",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const first = await delegate!.execute({
      agentName: "researcher",
      task: "Find official MCP specification",
    }, {
      sessionId: "session-3",
      workspacePath: testWorkspace,
      swarmState,
    });

    const second = await delegate!.execute({
      agentName: "researcher",
      task: "Find official MCP specification",
    }, {
      sessionId: "session-3",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(Object.values(swarmState.tasks)).toHaveLength(1);
    expect(runSubAgentMock).toHaveBeenCalledTimes(1);
  }, 15000);

  it("reuses partial graph nodes with the same taskId and signature instead of rerunning duplicate research", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: [
        `Sub-agent '${args.agentName}' timed out after 1000ms`,
        "Partial progress before interruption:",
        "- Tool calls executed: 3 (web_search, web_fetch, share_finding)",
        "- Iterations completed: 1",
      ].join("\n"),
      stats: {
        agentName: args.agentName,
        sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
        promptChars: 0,
        userContentChars: String(args.task ?? "").length,
        toolCount: 3,
        toolNames: ["web_search", "web_fetch", "share_finding"],
        iterations: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 5,
        model: "mock",
        capabilities: [],
        outcome: "partial",
        terminalState: "timeout",
      },
    }));

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const runTaskGraph = getTool("run_task_graph");
    expect(runTaskGraph).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Research protocols",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const graphArgs = {
      objective: "Research protocols",
      nodes: [
        { id: "gather_mcp", agentName: "researcher", task: "Find official MCP specification" },
      ],
    };

    const first = await runTaskGraph!.execute(graphArgs, {
      sessionId: "session-graph-reuse",
      workspacePath: testWorkspace,
      swarmState,
    });

    const second = await runTaskGraph!.execute(graphArgs, {
      sessionId: "session-graph-reuse",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
    expect(swarmState.tasks["gather_mcp"]?.status).toBe("partial");
    expect(second.output).toContain("gather_mcp [partial]");
  }, 15000);

  it("refuses to replay an identical failed delegated task in the same turn", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const { agentName, task, parentSessionId } = args;
      return {
      output: "Let me try with an empty string or null for the sessionId:",
      stats: {
        agentName,
        sessionId: `sub:${parentSessionId}:${agentName}:test`,
        promptChars: 0,
        userContentChars: String(task ?? "").length,
        toolCount: 1,
        toolNames: ["computer_list_windows"],
        iterations: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 5,
        model: "mock",
        capabilities: [],
        terminalState: "completed",
      },
    };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Desktop automation",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const args = {
      agentName: "researcher",
      task: "Type Hello World into the visible Copilot chat input.",
    };

    const first = await delegate!.execute(args, {
      sessionId: "session-repeat-failure",
      workspacePath: testWorkspace,
      swarmState,
    });

    const second = await delegate!.execute(args, {
      sessionId: "session-repeat-failure",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(first.success).toBe(false);
    expect(first.error).toContain("All candidate agents failed");
    expect(second.success).toBe(false);
    expect(second.error).toContain("already failed earlier in this turn");
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);
    expect(Object.values(swarmState.tasks)).toHaveLength(1);
  }, 15_000);

  it("allows retrying a failed task with a different explicit agent in the same turn", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-swarm-explicit-retry-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "mock-model" },
        },
      },
      subAgents: {
        evidence_analyst: {
          description: "Evidence analyst.",
          tools: ["web_search", "web_fetch"],
          maxIterations: 4,
        },
        researcher: {
          description: "Research specialist.",
          tools: ["web_search", "web_fetch"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const { agentName, task, parentSessionId } = args;
      return {
        output: agentName === "evidence_analyst"
          ? "Sub-agent produced no final response."
          : `${agentName}: official MCP sources collected for ${task}`,
        stats: {
          agentName,
          sessionId: `sub:${parentSessionId}:${agentName}:test`,
          promptChars: 0,
          userContentChars: String(task ?? "").length,
          toolCount: 1,
          toolNames: ["web_fetch"],
          iterations: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 5,
          model: "mock",
          capabilities: [],
          terminalState: "completed",
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Recover failed source lookup",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const first = await delegate!.execute({
      agentName: "evidence_analyst",
      task: "Find citation-grade primary sources for MCP.",
    }, {
      sessionId: "session-explicit-retry",
      workspacePath: tempDir,
      swarmState,
    });

    const second = await delegate!.execute({
      agentName: "researcher",
      task: "Find citation-grade primary sources for MCP.",
    }, {
      sessionId: "session-explicit-retry",
      workspacePath: tempDir,
      swarmState,
    });

    expect(first.success).toBe(false);
    expect(second.success).toBe(true);
    expect(second.metadata?.["taskId"]).toBe(first.metadata?.["taskId"]);
    expect(second.output).toContain("researcher");
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(2);

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.status).toBe("completed");
    expect(tasks[0]?.selectedAgent).toBe("researcher");
    expect(tasks[0]?.attempts).toHaveLength(2);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("evidence_analyst");
    expect(tasks[0]?.attempts[1]?.agentName).toBe("researcher");
  }, 15_000);

  it("does not invoke architect fallback after an explicitly requested agent fails", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      const { agentName, task, parentSessionId } = args;
      return {
      output: "Let me try with an empty string or null for the sessionId:",
      stats: {
        agentName,
        sessionId: `sub:${parentSessionId}:${agentName}:test`,
        promptChars: 0,
        userContentChars: String(task ?? "").length,
        toolCount: 1,
        toolNames: ["computer_session_attach"],
        iterations: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 5,
        model: "mock",
        capabilities: [],
        terminalState: "completed",
      },
    };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Remote desktop access",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "computer_use_agent",
      task: "Access the remote Windows machine at IP 192.0.2.10.",
    }, {
      sessionId: "session-explicit-agent-failure",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("All candidate agents failed");
    expect(result.error).not.toContain("Architect-designed agent");
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.attempts).toHaveLength(1);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("computer_use_agent");
    expect(tasks[0]?.attempts[0]?.status).toBe("failed");
  }, 15_000);

  it("preserves browser findings across a coordinator task graph for downstream specialists", async () => {
    runSubAgentMock.mockImplementation(async ({ agentName }: SubAgentRunOptions) => {
      if (agentName === "browser_agent") {
        return [
          "FACT: draw_date = 2026-03-24",
          "FACT: winning_numbers = 9 15 23 43 48",
          "FACT: euro_numbers = 3 5",
        ].join("\n");
      }
      if (agentName === "vision_browser_analyst") {
        return "FACT: evidence_source = official_results_page";
      }
      return "Summary completed from shared browser evidence.";
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const runTaskGraph = getTool("run_task_graph");
    expect(runTaskGraph).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Collect live draw results",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await runTaskGraph!.execute({
      objective: "Collect and synthesize browser evidence",
      nodes: [
        { id: "browse", agentName: "browser_agent", task: "Capture the rendered results page" },
        { id: "interpret", agentName: "vision_browser_analyst", task: "Interpret the captured browser evidence", dependsOn: ["browse"] },
        { id: "summarize", agentName: "summarizer", task: "Produce the final synthesis from shared evidence", dependsOn: ["interpret"] },
      ],
    }, {
      sessionId: "session-browser-graph",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(runSubAgentMock).toHaveBeenCalledTimes(3);
    expect(runSubAgentMock.mock.calls[0]?.[0]?.agentName).toBe("browser_agent");
    expect(runSubAgentMock.mock.calls[1]?.[0]?.agentName).toBe("vision_browser_analyst");
    expect(runSubAgentMock.mock.calls[2]?.[0]?.agentName).toBe("summarizer");

    const memory = await import("../swarm/memory.js");
    const facts = await memory.readAllFacts("session-browser-graph");
    expect(facts["draw_date"]).toBe("2026-03-24");
    expect(facts["winning_numbers"]).toBe("9 15 23 43 48");
    expect(facts["euro_numbers"]).toBe("3 5");
    expect(facts["evidence_source"]).toBe("official_results_page");
    expect(swarmState.tasks["summarize"]?.status).toBe("completed");
  }, 15000);

  it("accepts artifact-backed partial delegation without falling through to another agent", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (args.agentName === "paper_author") {
        return {
          output: "Saved the comparison paper draft and summarized the remaining caveats.",
          stats: {
            agentName: args.agentName,
            sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
            promptChars: 0,
            userContentChars: String(args.task ?? "").length,
            toolCount: 1,
            toolNames: ["generate_document"],
            iterations: 1,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 5,
            model: "mock",
            capabilities: [],
            outcome: "partial",
            terminalState: "max_iterations",
          },
          artifacts: [
            {
              outputPath: "reports/protocol-comparison.md",
              filename: "protocol-comparison.md",
              contentType: "text/markdown; charset=utf-8",
              previewMode: "markdown",
              sourceTool: "generate_document",
            },
          ],
        };
      }

      return {
        output: `${args.agentName}:${args.task}:fallback`,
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
          outcome: "success",
          terminalState: "completed",
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Draft the comparison packet",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "paper_author",
      fallbackAgents: ["summarizer"],
      task: "Write the protocol comparison paper.",
    }, {
      sessionId: "session-artifact-partial",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("paper_author");
    expect(result.metadata?.["delegationOutcome"]).toBe("partial");
    expect(result.metadata?.["attemptedAgents"]).toEqual(["paper_author"]);
    expect(result.metadata?.["artifacts"]).toEqual([
      expect.objectContaining({
        outputPath: "reports/protocol-comparison.md",
        previewMode: "markdown",
        sourceTool: "generate_document",
      }),
    ]);
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(1);

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.status).toBe("partial");
    expect(tasks[0]?.attempts).toHaveLength(1);
    expect(tasks[0]?.attempts[0]?.agentName).toBe("paper_author");
    expect(tasks[0]?.attempts[0]?.status).toBe("partial");
  }, 15000);

  it("injects artifact paths from earlier partial results into downstream agent context", async () => {
    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (args.agentName === "paper_author") {
        return {
          output: "Saved the comparison paper draft and summarized the remaining caveats.",
          stats: {
            agentName: args.agentName,
            sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
            promptChars: 0,
            userContentChars: String(args.task ?? "").length,
            toolCount: 1,
            toolNames: ["generate_document"],
            iterations: 1,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 5,
            model: "mock",
            capabilities: [],
            outcome: "partial",
            terminalState: "max_iterations",
          },
          artifacts: [
            {
              outputPath: "reports/protocol-comparison.md",
              filename: "protocol-comparison.md",
              contentType: "text/markdown; charset=utf-8",
              previewMode: "markdown",
              sourceTool: "generate_document",
            },
          ],
        };
      }

      return {
        output: `${args.agentName}:${args.task}:ok`,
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
          outcome: "success",
          terminalState: "completed",
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Draft and review the comparison packet",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const draftResult = await delegate!.execute({
      agentName: "paper_author",
      task: "Write the protocol comparison paper.",
    }, {
      sessionId: "session-artifact-context",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(draftResult.success).toBe(true);
    expect(draftResult.metadata?.["delegationOutcome"]).toBe("partial");

    const reviewResult = await delegate!.execute({
      agentName: "quality_supervisor",
      task: "Review the generated protocol comparison paper and decide whether one corrective pass is needed.",
    }, {
      sessionId: "session-artifact-context",
      workspacePath: testWorkspace,
      swarmState,
    });

    expect(reviewResult.success).toBe(true);
    expect(runSubAgentWithStatsMock).toHaveBeenCalledTimes(2);
    expect(runSubAgentWithStatsMock.mock.calls[1]?.[0]?.context).toContain("reports/protocol-comparison.md");
    expect(runSubAgentWithStatsMock.mock.calls[1]?.[0]?.context).toContain("generate_document");
  }, 15000);

  it("returns the best partial result when later fallbacks only produce inability disclaimers", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardedclaw-swarm-partial-"));
    tempDirs.push(tempDir);

    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: {
          model: { primary: "mock-model" },
        },
      },
      subAgents: {
        security_researcher: {
          description: "Security research specialist for CVE lookup and vulnerability advisories.",
          tools: ["web_search", "web_fetch"],
          maxIterations: 8,
        },
        distance_specialist: {
          description: "Navigation specialist for route distance and travel time.",
          tags: ["navigation", "distance", "travel"],
          tools: ["geocode_location", "route_distance_time"],
          maxIterations: 4,
        },
      },
    }), "utf8");

    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();

    runSubAgentWithStatsMock.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => {
      if (args.agentName === "security_researcher") {
        return {
          output: [
            "Top findings collected before iteration limit:",
            "- CVE-2026-0001 | CVSS 9.8 | Internet-facing RCE in Example Gateway",
            "- Exploit status: active exploitation reported by vendor advisory",
          ].join("\n"),
          stats: {
            agentName: args.agentName,
            sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
            promptChars: 0,
            userContentChars: String(args.task ?? "").length,
            toolCount: 8,
            toolNames: ["web_search", "web_fetch"],
            iterations: 8,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            maxIterations: 8,
            model: "mock",
            capabilities: [],
            outcome: "partial",
            terminalState: "max_iterations",
          },
        };
      }

      return {
        output: "I cannot access real-time databases or the internet to retrieve the latest CVEs released in the last 30 days.",
        stats: {
          agentName: args.agentName,
          sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`,
          promptChars: 0,
          userContentChars: String(args.task ?? "").length,
          toolCount: 0,
          toolNames: [],
          iterations: 0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          maxIterations: 4,
          model: "mock",
          capabilities: [],
          outcome: "success",
          terminalState: "completed",
        },
      };
    });

    const [{ getTool }] = await Promise.all([
      import("../tools/registry.js"),
      import("../tools/sub-agent.js"),
    ]);

    const delegate = getTool("delegate_to_agent");
    expect(delegate).toBeDefined();

    const swarmState: SwarmState = {
      objective: "Research recent CVEs",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {},
    };

    const result = await delegate!.execute({
      agentName: "security_researcher",
      fallbackAgents: ["distance_specialist"],
      task: "Research the top 3 most critical CVEs released in the last 30 days.",
    }, {
      sessionId: "session-security-partial",
      workspacePath: tempDir,
      swarmState,
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain("security_researcher");
    expect(result.output).toContain("CVE-2026-0001");
    expect(result.metadata?.["agentName"]).toBe("security_researcher");
    expect(result.metadata?.["delegationOutcome"]).toBe("partial");
    expect(result.metadata?.["attemptedAgents"]).toEqual(["security_researcher"]);

    const tasks = Object.values(swarmState.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.status).toBe("partial");
    expect(tasks[0]?.selectedAgent).toBe("security_researcher");
  }, 15000);
});