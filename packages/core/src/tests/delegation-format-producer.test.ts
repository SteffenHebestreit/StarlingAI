import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../tools/registry.js";
import type { SubAgentRunOptions, SubAgentRunResult } from "../agent/sub-agent.js";

/**
 * A ROUTED DELEGATION TO MAKE A FILE OF A NAMED FORMAT GOES TO AN AGENT THAT CAN WRITE IT.
 *
 * Phase 4 lab, 2026-12-07: a coordinator delegated "Erstelle ein Word-Dokument (.docx) …" naming no
 * agent. Step 1b's shortened query had lost the extension and put policy_compliance_reviewer first,
 * which holds no .docx writer: it handed back a Python script instead of the document. The router's
 * ranking is replayed here; the agents' tool lists are what decides.
 */
const runner = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());
const ranking = vi.hoisted(() => ({ current: [] as Array<{ name: string; score: number }> }));

vi.mock("../agent/sub-agent.js", () => ({
  runSubAgent: vi.fn(),
  runSubAgentWithStats: runner,
}));
vi.mock("../audit/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../audit/logger.js")>();
  return {
    ...actual,
    logAudit: (...args: Parameters<typeof actual.logAudit>) => { audit(...args); return actual.logAudit(...args); },
  };
});
vi.mock("../tools/agent-routing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/agent-routing.js")>();
  return {
    ...actual,
    resolveAgentRouting: async (query: string, opts?: { minConfidence?: "high" | "medium" | "low"; excludeAgents?: string[] }) => ({
      query, minConfidence: opts?.minConfidence ?? "medium", mode: "hybrid" as const,
      results: ranking.current.filter((entry) => !(opts?.excludeAgents ?? []).includes(entry.name)).map((entry) => ({
        name: entry.name, description: `${entry.name} test agent`, model: "mock", confidence: "high" as const,
        score: entry.score, matchedTerms: [], capabilities: [], tags: [],
      })),
      weakCandidates: [], gated: false, trippedAgents: [], allLowConfidence: false, nearMisses: [],
    }),
  };
});

const ranAgents = () => runner.mock.calls.map((call) => (call[0] as SubAgentRunOptions).agentName);
const rows = (type: string) => audit.mock.calls.filter((call) => call[0] === type).map((call) => call[1] as Record<string, unknown>);

const DOCX_TASK = "Erstelle ein Word-Dokument (.docx) „Sicherheitsunterweisung Werkstatt“ mit einer Überschrift und fünf nummerierten Regeln.";

describe("a routed delegation to make a .docx", () => {
  let tempDir = "";

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "sai-format-producer-"));
    writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({
      workspacePath: tempDir,
      agents: {
        defaults: { model: { primary: "mock-model" } },
        ephemeralGeneration: { enabled: false, skillMatchThreshold: 0.75 },
      },
      subAgents: {
        // Tool lists cut to what decides: who holds a .docx writer, who runs code, who neither.
        policy_compliance_reviewer: { description: "Reviews policies.", systemPrompt: "Test.", tools: ["read_file", "write_file", "edit_file"], maxIterations: 4 },
        meeting_briefing_agent: { description: "Writes briefings.", systemPrompt: "Test.", tools: ["read_file", "write_file", "generate_docx", "generate_pdf"], maxIterations: 4 },
        swarm_maintainer: { description: "Maintains the swarm.", systemPrompt: "Test.", tools: ["read_file", "write_file", "shell_exec"], maxIterations: 4 },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");
    // The session store resolves its path when the module loads; a temp one, not the source tree's.
    process.env["SAI_SESSION_STORE"] = join(tempDir, "sessions.json");
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    // The step-1b ranking of the lab run, all above the threshold.
    ranking.current = [
      { name: "policy_compliance_reviewer", score: 0.78 },
      { name: "swarm_maintainer", score: 0.77 },
      { name: "meeting_briefing_agent", score: 0.765 },
    ];
    runner.mockImplementation(async (args: SubAgentRunOptions): Promise<SubAgentRunResult> => ({
      output: "Das Dokument ist erstellt.",
      artifacts: [{ outputPath: "generated/Sicherheitsunterweisung.docx", sourceTool: "generate_docx" }],
      stats: {
        agentName: args.agentName, sessionId: `sub:${args.parentSessionId}:${args.agentName}:test`, promptChars: 0, userContentChars: 0,
        toolCount: 1, toolNames: ["generate_docx"], iterations: 1, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        maxIterations: 4, model: "mock", capabilities: [], terminalState: "completed", outcome: "success",
      },
    }));
  });

  afterEach(async () => {
    rmSync(tempDir, { recursive: true, force: true });
    delete process.env["SAI_CONFIG_PATH"];
    delete process.env["SAI_SESSION_STORE"];
    runner.mockReset();
    audit.mockReset();
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
    await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
  });

  const delegate = async (task: string, sessionMessages: Array<{ role: "user"; content: string; metadata?: Record<string, unknown> }> = []) => {
    const { createSession } = await import("../agent/session.js");
    const session = createSession({ sessionId: `format-producer-${Date.now()}-${Math.random()}`, channel: "webchat" });
    for (const message of sessionMessages) session.addMessage(message);
    const { getTool } = await import("../tools/registry.js");
    await import("../tools/sub-agent.js");
    return getTool("delegate_to_agent")!.execute({ task, deliverable: "file" }, { sessionId: session.id, workspacePath: tempDir } as ToolContext);
  };

  it("runs the first candidate that can write the format, in the router's order", async () => {
    const result = await delegate(DOCX_TASK);

    expect(result.success).toBe(true);
    // swarm_maintainer could too (shell_exec), and is ahead of meeting_briefing_agent in the
    // router's order: capable candidates keep that order, as search_agents keeps it.
    expect(ranAgents()).toEqual(["swarm_maintainer"]);
    expect(rows("delegation_routing_format_producer_first")).toEqual([
      expect.objectContaining({ outputFormats: ["docx"], passedOver: "policy_compliance_reviewer", selected: "swarm_maintainer" }),
    ]);
  }, 30_000);

  it("runs the router's pick when the task names no format (discriminance control)", async () => {
    await delegate("Erstelle ein Word-Dokument „Sicherheitsunterweisung Werkstatt“ mit einer Überschrift und fünf nummerierten Regeln.");

    expect(ranAgents()).toEqual(["policy_compliance_reviewer"]);
    expect(rows("delegation_routing_format_producer_first")).toEqual([]);
  }, 30_000);

  it("runs the router's pick when the user handed over a .docx in this session: that file is the input", async () => {
    await delegate(DOCX_TASK, [{ role: "user", content: "Mach daraus ein neues Dokument", metadata: { attachments: [{ filename: "Unterweisung.docx" }] } }]);

    expect(ranAgents()).toEqual(["policy_compliance_reviewer"]);
  }, 30_000);

  it("runs a .docx writer when the router put it behind the pick", async () => {
    ranking.current = [
      { name: "policy_compliance_reviewer", score: 0.78 },
      { name: "meeting_briefing_agent", score: 0.77 },
      { name: "swarm_maintainer", score: 0.765 },
    ];
    await delegate(DOCX_TASK);

    expect(ranAgents()).toEqual(["meeting_briefing_agent"]);
  }, 30_000);
});
