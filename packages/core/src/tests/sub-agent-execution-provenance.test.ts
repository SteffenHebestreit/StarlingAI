import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResult } from "../tools/registry.js";
import {
  INCIDENT,
  INCIDENT_EXECUTIONS,
  INVENTED_FIGURES,
  MASKED_REPLY,
  recordedResult,
} from "./support/figure-provenance-incident.js";

const completeMock = vi.fn();

vi.mock("../providers/lmstudio.js", async (importActual) => ({
  ...(await importActual<typeof import("../providers/lmstudio.js")>()),
  LMStudioProvider: class {
    async complete(messages: unknown, tools: unknown, signal?: AbortSignal) {
      return completeMock(messages, tools, signal);
    }
  },
}));

/**
 * A RUN WHOSE CODE NEVER COMPLETED WITH OUTPUT CANNOT HAND BACK A COMPUTED FIGURE (E2E 2026-10-07).
 *
 * The coder wrote primes.js; three of its sandbox runs failed, three printed nothing, and run_script
 * failed too. Its answer gave a table with "8.393" primes summing to "7.597.648.268", values no tool
 * had returned, and the run reported success. The run now counts its executions at the call site
 * and, while none of them completed with output, masks every figure of its answer that nothing it
 * received or executed contained, and does not report success.
 */
type Message = { role: string; content?: string | null };
type Handler = (args: Record<string, unknown>) => ToolResult;

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const call = (id: string, name: string, args: Record<string, unknown>) =>
  ({ content: "", tool_calls: [{ id, name, arguments: args }], usage, finishReason: "tool_calls" });
const answer = (content: string) => ({ content, tool_calls: [], usage, finishReason: "stop" });
const toolResultsIn = (messages: Message[]) => messages.filter((m) => m.role === "tool").length;
const systemIncludes = (messages: Message[], marker: string) =>
  messages.some((m) => m.role === "system" && String(m.content ?? "").includes(marker));
const promptText = (messages: Message[]) => messages.map((m) => String(m.content ?? "")).join("\n");
/** The trailing system message: where the loop's per-iteration nudges ride. */
const trailingNudge = (messages: Message[]) => {
  const last = messages.at(-1);
  return last?.role === "system" && messages.length > 1 ? String(last.content ?? "") : "";
};

/** A script of calls, one per iteration, then the answer. */
const scripted = (calls: Array<{ tool: string; args: Record<string, unknown> }>, finalAnswer: string) =>
  (messages: Message[]) => {
    const done = toolResultsIn(messages);
    const next = calls[done];
    return next ? call(`c${done + 1}`, next.tool, next.args) : answer(finalAnswer);
  };
/** The same script followed in call order, for a run whose trim drops tool results from the prompt. */
const inCallOrder = (calls: Array<{ tool: string; args: Record<string, unknown> }>, finalAnswer: string) => {
  let made = 0;
  return () => {
    const next = calls[made];
    made += 1;
    return next ? call(`c${made}`, next.tool, next.args) : answer(finalAnswer);
  };
};

const silent = (command: string): ToolResult =>
  ({ success: true, output: "(no output)", metadata: { command, exitCode: 0, sandboxed: true, programOutputChars: 0 } });
const failed = (stderr = ""): ToolResult => ({
  success: false,
  output: stderr,
  error: `Exit code 1: Command failed: docker run --rm --network=none starlingai/sandbox:latest sh -lc node check.js\n${stderr}`,
  metadata: { sandboxed: true, exitCode: 1, programOutputChars: stderr.trim().length },
});
const printed = (output: string): ToolResult =>
  ({ success: true, output, metadata: { exitCode: 0, sandboxed: true, programOutputChars: output.trim().length } });

describe("the code a delegated run executed, and the figures it states", () => {
  let tempDir = "";
  let shared: Array<Record<string, unknown>> = [];

  const writeConfig = (contextWindow?: number) => {
    const coderTools = [
      "write_file", "read_file", "list_files", "grep_files", "shell_exec", "run_script",
      "share_finding", "share_evidence", "read_shared_facts", "git_commit",
    ];
    writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({
      // The outcomes ledger is written under the deployment's workspace (agent/outcomes.ts).
      workspacePath: tempDir,
      subAgents: {
        coder: {
          description: "Writes and runs code in the sandbox.",
          systemPrompt: "CODER-KQ Write the script, run it in the sandbox and report what it printed.",
          tools: coderTools,
          maxIterations: 10,
        },
        short_coder: {
          description: "Writes and runs code in the sandbox, briefly.",
          systemPrompt: "SHORT-KQ Run the script in the sandbox and report what it printed.",
          tools: coderTools,
          maxIterations: 4,
        },
        one_shot_coder: {
          description: "Runs a batch of checks in the sandbox.",
          systemPrompt: "ONE-SHOT-KQ Run the checks in the sandbox and report what they printed.",
          tools: ["shell_exec"],
          maxIterations: 1,
        },
        facts_coder: {
          description: "Runs one script in the sandbox and reports.",
          systemPrompt: "FACTS-KQ Run the script in the sandbox and report what it printed.",
          tools: ["shell_exec", "share_finding"],
          maxIterations: 1,
        },
        server_coder: {
          description: "Works on servers and runs code in the sandbox.",
          systemPrompt: "SERVER-KQ Work on the server, run the script in the sandbox and report what it printed.",
          tools: ["ssh_exec", "shell_exec", "write_file"],
          maxIterations: 8,
        },
        lean_coder: {
          description: "Reads notes and runs code in the sandbox.",
          systemPrompt: "LEAN-KQ Read the notes, run the check and report.",
          tools: ["read_file", "shell_exec"],
          maxIterations: 6,
          ...(contextWindow ? { model: { contextWindow } } : {}),
        },
        slow_coder: {
          description: "Writes and runs code in the sandbox, against a short deadline.",
          systemPrompt: "SLOW-KQ Run the script in the sandbox and report what it printed.",
          tools: coderTools,
          maxIterations: 10,
          turnTimeoutMs: 5000,
        },
        build_lead: {
          description: "Coordinates code work.",
          systemPrompt: "LEAD-KQ Hand the computation to the coder.",
          tools: ["delegate_to_agent", "share_finding"],
          maxIterations: 4,
        },
        fan_lead: {
          description: "Coordinates code work in parallel.",
          systemPrompt: "FAN-LEAD-KQ Hand the computation to the coder.",
          tools: ["parallel_delegate"],
          maxIterations: 4,
        },
        report_writer: {
          description: "Writes reports.",
          systemPrompt: "WRITER-KQ Write the report file.",
          tools: ["write_file"],
          maxIterations: 3,
        },
        graph_lead: {
          description: "Coordinates code work as a task graph.",
          systemPrompt: "GRAPH-LEAD-KQ Hand the computation to the coder.",
          tools: ["run_task_graph"],
          maxIterations: 4,
        },
        workflow_lead: {
          description: "Coordinates code work through a saved workflow.",
          systemPrompt: "WORKFLOW-LEAD-KQ Run the counting workflow.",
          tools: ["run_workflow"],
          maxIterations: 4,
        },
        notes_lead: {
          description: "Coordinates a code check and reads notes.",
          systemPrompt: "NOTES-LEAD-KQ Have the coder check the code, read the notes and summarize.",
          tools: ["delegate_to_agent", "read_file"],
          maxIterations: 4,
        },
      },
    }), "utf8");
  };

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "sai-execution-provenance-"));
    shared = [];
    writeConfig();
    process.env["SAI_CONFIG_PATH"] = join(tempDir, "starlingai.json");
    vi.resetModules();
    (await import("../config/loader.js")).resetConfigForTests();
  });

  afterEach(async () => {
    delete process.env["SAI_CONFIG_PATH"];
    completeMock.mockReset();
    (await import("../config/loader.js")).resetConfigForTests();
    await (await import("../swarm/memory.js")).resetSharedMemoryForTests();
    rmSync(tempDir, { recursive: true, force: true });
    vi.resetModules();
  });

  /** Fake tools, registered after the real ones have loaded, so none of them replaces a fake mid-run.
   *  `realShare` keeps the real share_finding, which formats what it stores and echoes it. */
  const registerTools = async (handlers: Record<string, Handler>, { realShare = false } = {}) => {
    await import("../tools/sub-agent.js");
    await Promise.all([
      import("../tools/filesystem.js"),
      import("../tools/code-navigation.js"),
      import("../tools/shell.js"),
      import("../tools/git.js"),
      import("../tools/memory.js"),
    ]);
    const { registerTool } = await import("../tools/registry.js");
    const all: Record<string, Handler> = {
      ...(realShare ? {} : {
        share_finding: (args: Record<string, unknown>) => {
          shared.push(args);
          return { success: true, output: `Finding "${String(args["key"])}" shared.` };
        },
      }),
      git_commit: () => ({ success: true, output: "[main 4f3c2a1] add primes script\n 1 file changed, 23 insertions(+)", metadata: { sandboxed: true } }),
      ...handlers,
    };
    for (const [name, execute] of Object.entries(all)) {
      registerTool({
        name,
        description: `Fake ${name}.`,
        parameters: { type: "object", properties: {} },
        async execute(args) {
          return execute(args);
        },
      });
    }
  };

  /** The recorded results of the incident, by tool and arguments. */
  const incidentTools = (): Record<string, Handler> => ({
    write_file: (args) => recordedResult("write_file", args),
    list_files: (args) => recordedResult("list_files", args),
    shell_exec: (args) => recordedResult("shell_exec", args),
    run_script: (args) => recordedResult("run_script", args),
  });

  const runAgent = async (agentName: string, task: string, parentSessionId: string, context?: string, deliverable?: "file") => {
    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    return runSubAgentWithStats({
      agentName,
      task,
      ...(context ? { context } : {}),
      ...(deliverable ? { deliverable } : {}),
      parentSessionId,
      workspacePath: tempDir,
      approvalCallback: async () => true,
    });
  };

  const captureAudit = async () => {
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const { subscribeToAudit } = await import("../audit/logger.js");
    const unsubscribe = subscribeToAudit((event) => {
      events.push({ type: event.type, data: event.data as Record<string, unknown> });
    });
    return { events, unsubscribe };
  };

  it("(a) the incident replayed: its two invented figures are masked and the run is partial", async () => {
    await registerTools(incidentTools());
    // Read when each call is made: the history's messages are rewritten in place later on.
    const nudges: string[] = [];
    completeMock.mockImplementation(async (messages: Message[]) => {
      nudges.push(trailingNudge(messages));
      return scripted(INCIDENT.calls, INCIDENT.reply)(messages);
    });
    const audit = await captureAudit();

    try {
      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-incident");

      // The replay is the incident: every recorded call ran, and the reply came back after them.
      expect(completeMock).toHaveBeenCalledTimes(INCIDENT.calls.length + 1);
      // The ninth call and the forced tenth were told what the executions did, not "synthesize".
      expect(nudges[8]).toContain("None of your 6 code executions has completed with output yet (3 failed, 3 printed nothing)");
      expect(nudges[9]).toContain("None of your 7 code executions completed with output (4 failed, 3 printed nothing)");
      expect(result.output).toBe(MASKED_REPLY);
      for (const figure of INVENTED_FIGURES) expect(result.output).not.toContain(figure);
      expect(result.output).toContain("[100000, 200000]");
      expect(result.stats.outcome).toBe("partial");
      expect(result.executions).toEqual(INCIDENT_EXECUTIONS);
      // What it did write is still reported.
      expect(result.artifacts?.some((artifact) => artifact["outputPath"] === "generated/primes.js")).toBe(true);
      const flagged = audit.events.find((event) => event.type === "guardrail_flagged"
        && event.data["type"] === "sub_agent_unobserved_figures_masked");
      expect(flagged?.data).toMatchObject({ agentName: "coder", site: "final_answer", masked: 2, attempted: 7, failed: 4 });
      const completed = audit.events.find((event) => event.type === "sub_agent_completed" && event.data["agentName"] === "coder");
      expect(completed?.data["executions"]).toEqual(INCIDENT_EXECUTIONS);
      expect(completed?.data["outcome"]).toBe("partial");
      // The outcomes ledger, which routing and memory feedback read, gets the same verdict.
      const { readRecentOutcomes } = await import("../agent/outcomes.js");
      expect(readRecentOutcomes(tempDir).at(-1)).toMatchObject({ agent: "coder", outcome: "partial" });
      // Each sandbox call's audit row says how it ended and what it printed: the E2E check reads it.
      const done = (toolCallId: string) => audit.events.find((event) => event.type === "sub_agent_tool_call"
        && event.data["phase"] === "done" && event.data["toolCallId"] === toolCallId);
      expect(done("c2")?.data["metadata"]).toMatchObject({ exitCode: 1, programOutputChars: 0 });
      expect(done("c6")?.data["metadata"]).toMatchObject({ exitCode: 0, programOutputChars: 0 });
    } finally {
      audit.unsubscribe();
    }
  }, 60_000);

  it("(b) counts every execution, past the six failed calls the run hands back", async () => {
    const runs = [
      ...["node a.js", "node b.js", "node c.js", "node d.js"].map((command) => ({ tool: "shell_exec", args: { command } })),
      ...["a.js", "b.js", "c.js", "d.js"].map((path) => ({ tool: "run_script", args: { path } })),
    ];
    await registerTools({ shell_exec: () => failed(), run_script: () => failed() });
    completeMock.mockImplementation(async (messages: Message[]) => scripted(runs, "Keine Ausführung lief durch.")(messages));

    const result = await runAgent("coder", "Run the four scripts.", "parent-provenance-uncapped");

    expect(result.toolFailures).toHaveLength(6);
    expect(result.executions).toEqual({ attempted: 8, failed: 8, succeededWithOutput: 0 });
  }, 60_000);

  it("(c) a git call is not an execution: its output cannot stand in for a computation", async () => {
    await registerTools({ shell_exec: () => failed() });
    completeMock.mockImplementation(async (messages: Message[]) => scripted([
      { tool: "git_commit", args: { message: "add primes script" } },
      { tool: "shell_exec", args: { command: "node primes.js" } },
    ], "Die Summe ist 1255204276.")(messages));

    const result = await runAgent("coder", "Commit the script, run it and give the sum.", "parent-provenance-git");

    expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0, unobservedFigures: 1 });
    expect(result.output).toBe("Die Summe ist [not observed].");
  }, 60_000);

  it("(d) a figure shared while no execution has completed with output reaches the store masked", async () => {
    await registerTools({ shell_exec: () => failed() });
    completeMock.mockImplementation(async (messages: Message[]) => scripted([
      { tool: "shell_exec", args: { command: "node primes.js" } },
      { tool: "share_finding", args: { key: "prime_count", value: "8393" } },
    ], "Das Skript lief nicht.")(messages));

    const result = await runAgent("coder", INCIDENT.task, "parent-provenance-share");

    expect(shared).toEqual([{ key: "prime_count", value: "[not observed]" }]);
    expect(result.executions?.unobservedFigures).toBe(1);
    expect(result.stats.outcome).not.toBe("success");
  }, 60_000);

  describe("(e) the last two nudges say what the executions did instead of 'synthesize what you gathered'", () => {
    const runShort = async (firstResult: ToolResult) => {
      await registerTools({
        shell_exec: (args) => (args["command"] === "mkdir -p out" ? firstResult : failed()),
        run_script: () => failed(),
      });
      // Read when each call is made: the history's messages are rewritten in place later on.
      const nudges: string[] = [];
      completeMock.mockImplementation(async (messages: Message[]) => {
        nudges.push(trailingNudge(messages));
        return scripted([
          { tool: "shell_exec", args: { command: "mkdir -p out" } },
          { tool: "shell_exec", args: { command: "node primes.js" } },
          { tool: "run_script", args: { path: "primes.js" } },
        ], "Nichts lief durch.")(messages);
      });
      await runAgent("short_coder", "Run primes.js and report the count.", "parent-provenance-nudges");
      expect(nudges).toHaveLength(4);
      return { budgetWarning: nudges[2]!, finalIteration: nudges[3]! };
    };

    it("while none completed with output", async () => {
      const { budgetWarning, finalIteration } = await runShort(silent("mkdir -p out"));
      expect(finalIteration).toContain("FINAL ITERATION");
      expect(finalIteration).toContain("None of your 3 code executions completed with output (2 failed, 1 printed nothing)");
      expect(finalIteration).not.toContain("Synthesize everything you have gathered");
      expect(budgetWarning).toContain("BUDGET WARNING");
      expect(budgetWarning).toContain("None of your 2 code executions has completed with output yet (1 failed, 1 printed nothing)");
      expect(budgetWarning).not.toContain("You have already gathered substantial content");
    }, 60_000);

    it("control: an execution that printed keeps both original texts", async () => {
      const { budgetWarning, finalIteration } = await runShort(printed("created out/"));
      expect(finalIteration).toContain("Synthesize everything you have gathered");
      expect(finalIteration).not.toContain("None of your");
      expect(budgetWarning).toContain("You have already gathered substantial content");
      expect(budgetWarning).not.toContain("None of your");
    }, 60_000);

    it("control: a coordinator that ran no code itself keeps both original texts", async () => {
      // Its record adds up its coder's, whose one grep matched nothing (exit 1), and nothing was
      // masked. Told "None of your 1 code execution…", it was invited to delegate again, and its
      // final nudge lost "include ALL content … verbatim" for the notes it had read.
      await registerTools({
        shell_exec: () => failed(),
        read_file: (args) => ({ success: true, output: `Inhalt von ${String(args["path"])}: Die API antwortet mit Status ok.` }),
      });
      const nudges: string[] = [];
      completeMock.mockImplementation(async (messages: Message[]) => {
        if (!systemIncludes(messages, "NOTES-LEAD-KQ")) {
          return scripted([{ tool: "shell_exec", args: { command: "grep -n TODO src/app.js" } }], "Keine TODO-Einträge gefunden.")(messages);
        }
        nudges.push(trailingNudge(messages));
        return scripted([
          { tool: "delegate_to_agent", args: { agentName: "coder", task: "Suche TODO in src/app.js." } },
          { tool: "read_file", args: { path: "notes/api.md" } },
          { tool: "read_file", args: { path: "notes/status.md" } },
        ], "Zusammenfassung der Notizen.")(messages);
      });

      const result = await runAgent("notes_lead", "Fasse die Notizen zusammen und prüfe die TODOs.", "parent-provenance-lead-nudges");

      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0 });
      expect(nudges).toHaveLength(4);
      expect(nudges[2]).toContain("You have already gathered substantial content");
      expect(nudges[2]).not.toContain("None of your");
      expect(nudges[3]).toContain("Synthesize everything you have gathered");
      expect(nudges[3]).not.toContain("None of your");
    }, 60_000);
  });

  it("(f) a figure the run read early still counts after the trim removed it from the history", async () => {
    // Small window: the read result fits on the second call, and once it is stale and the long
    // stack trace has arrived the trim drops or digests it.
    writeConfig(TRIM_CONTEXT_WINDOW);
    (await import("../config/loader.js")).resetConfigForTests();
    // 4711 sits past the digest's 1,200-character head and before its 400-character tail.
    const notes = [
      "Projektnotizen zur Sandbox.",
      ...Array.from({ length: 30 }, () => "Eine Zeile ohne Zahlen, damit die Notiz lang genug ist."),
      "Kennzahl: 4711",
      ...Array.from({ length: 14 }, () => "Noch eine Zeile ohne Zahlen am Ende der Notiz."),
    ].join("\n");
    const stackTrace = Array.from({ length: 90 }, () => "    at Object.<anonymous> (/workspace/check.js) node internal module loader").join("\n");
    await registerTools({
      read_file: () => ({ success: true, output: notes }),
      shell_exec: (args) => (args["command"] === "node check.js" ? failed(stackTrace) : silent(String(args["command"]))),
    });
    const finalAnswer = "Laut notes.txt ist die Kennzahl 4711; berechnet wurde nichts, keine Ausführung lieferte eine Ausgabe.";
    const next = inCallOrder([
      { tool: "read_file", args: { path: "notes.txt" } },
      { tool: "shell_exec", args: { command: "node check.js" } },
      { tool: "shell_exec", args: { command: "node check.js --quiet" } },
    ], finalAnswer);
    // Read when each call is made: the trim rewrites the history's messages in place.
    const prompts: string[] = [];
    completeMock.mockImplementation(async (messages: Message[]) => {
      prompts.push(promptText(messages));
      return next();
    });

    const result = await runAgent("lean_coder", "Read notes.txt, then run check.js.", "parent-provenance-trim");

    // The precondition, or this proves nothing: the model read 4711, and the trim later removed it.
    expect(prompts).toHaveLength(4);
    expect(prompts[1]).toContain("Kennzahl: 4711");
    expect(prompts[3]).not.toContain("4711");
    expect(result.executions).toEqual({ attempted: 2, failed: 1, succeededWithOutput: 0 });
    expect(result.output).toBe(finalAnswer);
  }, 60_000);

  describe("(g) controls: what no figure check may touch", () => {
    it("a run whose script printed keeps its figures in any grouping and succeeds", async () => {
      await registerTools({ shell_exec: () => printed("Anzahl der Primzahlen: 8392\nSumme der Primzahlen:   1255204276") });
      const finalAnswer = "Es gibt 8.392 Primzahlen zwischen 100.000 und 200.000; ihre Summe ist 1.255.204.276.";
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        { tool: "shell_exec", args: { command: "node primes.js" } },
      ], finalAnswer)(messages));

      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-printed");

      expect(result.output).toBe(finalAnswer);
      expect(result.stats.outcome).toBe("success");
    }, 60_000);

    it("a silent run whose answer states no figure is left as it was", async () => {
      await registerTools({ shell_exec: (args) => silent(String(args["command"])) });
      const finalAnswer = "Der Ordner out ist angelegt.";
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        { tool: "shell_exec", args: { command: "mkdir -p out" } },
      ], finalAnswer)(messages));

      const result = await runAgent("coder", "Create the folder out.", "parent-provenance-mkdir");

      expect(result.output).toBe(finalAnswer);
      expect(result.stats.outcome).toBe("success");
    }, 60_000);

    it("an honest report quotes the command and the exit code it saw", async () => {
      await registerTools({ ...incidentTools() });
      const finalAnswer = "Das Skript primes.js lief nicht: run_script endete mit Exit code 1, und `ls /usr/bin/ | head -50` gab nichts aus. "
        + "Ich nenne deshalb keine Zahlen.";
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        { tool: "shell_exec", args: { command: "ls /usr/bin/ | head -50" } },
        { tool: "run_script", args: { path: "primes.js" } },
      ], finalAnswer)(messages));

      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-honest");

      expect(result.output).toBe(finalAnswer);
      expect(result.executions?.unobservedFigures).toBeUndefined();
    }, 60_000);
  });

  it("(h) a coordinator whose specialist masked figures did not succeed either", async () => {
    await registerTools(incidentTools());
    completeMock.mockImplementation(async (messages: Message[]) => {
      if (!systemIncludes(messages, "LEAD-KQ")) return scripted(INCIDENT.calls, INCIDENT.reply)(messages);
      return toolResultsIn(messages) === 0
        ? call("d1", "delegate_to_agent", { agentName: "coder", task: INCIDENT.task })
        : answer("Der Coder hat primes.js geschrieben, aber keine Ausführung lieferte ein Ergebnis.");
    });

    const result = await runAgent("build_lead", INCIDENT.task, "parent-provenance-coordinator");

    expect(result.executions?.unobservedFigures).toBe(2);
    expect(result.stats.outcome).toBe("partial");
  }, 60_000);

  describe("(h) a coordinator that holds no sandbox tool", () => {
    // Its coder's figures came back masked, and it filled them in from its own head: in review,
    // build_lead answered "8392 … 1255204276" over a coder whose only execution had failed, and
    // nothing masked its answer or its share, because it held no tool that runs code.
    it("is masked against what it received, in its answer and in what it shares", async () => {
      await registerTools(incidentTools());
      completeMock.mockImplementation(async (messages: Message[]) => {
        if (!systemIncludes(messages, "LEAD-KQ")) return scripted(INCIDENT.calls, INCIDENT.reply)(messages);
        return scripted([
          { tool: "delegate_to_agent", args: { agentName: "coder", task: INCIDENT.task } },
          { tool: "share_finding", args: { key: "prime_sum", value: "1255204276" } },
        ], "Ergebnis: Es gibt 8392 Primzahlen, ihre Summe ist 1255204276.")(messages);
      });

      const result = await runAgent("build_lead", INCIDENT.task, "parent-provenance-coordinator-own");

      expect(result.output).toBe("Ergebnis: Es gibt [not observed] Primzahlen, ihre Summe ist [not observed].");
      expect(shared).toEqual([{ key: "prime_sum", value: "[not observed]" }]);
      // The coder's two, the share's one and the answer's two.
      expect(result.executions).toEqual({ ...INCIDENT_EXECUTIONS, unobservedFigures: 5 });
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    it("control: what its coder's script printed it restates as it was", async () => {
      await registerTools({ shell_exec: () => printed("Anzahl der Primzahlen: 8392\nSumme der Primzahlen:   1255204276") });
      const leadAnswer = "Ergebnis: Es gibt 8.392 Primzahlen, ihre Summe ist 1.255.204.276.";
      completeMock.mockImplementation(async (messages: Message[]) => {
        if (!systemIncludes(messages, "LEAD-KQ")) {
          return scripted([{ tool: "shell_exec", args: { command: "node primes.js" } }], "Es gibt 8392 Primzahlen, Summe 1255204276.")(messages);
        }
        return scripted([{ tool: "delegate_to_agent", args: { agentName: "coder", task: INCIDENT.task } }], leadAnswer)(messages);
      });

      const result = await runAgent("build_lead", INCIDENT.task, "parent-provenance-coordinator-printed");

      expect(result.output).toBe(leadAnswer);
      expect(result.executions).toEqual({ attempted: 1, failed: 0, succeededWithOutput: 1 });
      expect(result.stats.outcome).toBe("success");
    }, 60_000);
  });

  describe("(s) a coordinator's fan-out hands back what its specialist executed", () => {
    // In review parallel_delegate, run_task_graph and run_workflow dropped the coder's record, so a
    // coordinator restating the coder's masked figures through them went out unmasked as a success;
    // through delegate_to_agent the same answer was masked and partial.
    const MADE_UP = "Ergebnis: Es gibt 8392 Primzahlen, ihre Summe ist 1255204276.";
    const runLead = async (lead: string, marker: string, fanOut: { tool: string; args: Record<string, unknown> }, root: string, leadAnswer = MADE_UP) => {
      completeMock.mockImplementation(async (messages: Message[]) => {
        if (!systemIncludes(messages, marker)) return scripted(INCIDENT.calls, INCIDENT.reply)(messages);
        return scripted([fanOut], leadAnswer)(messages);
      });
      return runAgent(lead, INCIDENT.task, root);
    };
    const parallel = { tool: "parallel_delegate", args: { tasks: [{ agentName: "coder", task: INCIDENT.task }] } };

    it("through parallel_delegate", async () => {
      await registerTools(incidentTools());
      const result = await runLead("fan_lead", "FAN-LEAD-KQ", parallel, "parent-provenance-fan-parallel");

      expect(result.output).toBe("Ergebnis: Es gibt [not observed] Primzahlen, ihre Summe ist [not observed].");
      // The coder's two and the lead's two.
      expect(result.executions).toEqual({ ...INCIDENT_EXECUTIONS, unobservedFigures: 4 });
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    it("through run_task_graph", async () => {
      await registerTools(incidentTools());
      const result = await runLead("graph_lead", "GRAPH-LEAD-KQ", {
        tool: "run_task_graph",
        args: { nodes: [{ id: "count", agentName: "coder", task: INCIDENT.task }] },
      }, "parent-provenance-fan-graph");

      expect(result.output).toBe("Ergebnis: Es gibt [not observed] Primzahlen, ihre Summe ist [not observed].");
      expect(result.executions).toEqual({ ...INCIDENT_EXECUTIONS, unobservedFigures: 4 });
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    it("through run_workflow", async () => {
      // The workflow's own runner is tools/workflow-catalog.ts; here it hands back the record its
      // coder step left, as it now does.
      await registerTools({
        run_workflow: () => ({
          success: true,
          output: "Workflow prime_count [job] completed.\n\n## Count\n\nEs gibt [not observed] Primzahlen.",
          metadata: {
            workflowName: "prime_count",
            workflowType: "job",
            specialistExecutions: { ...INCIDENT_EXECUTIONS, unobservedFigures: 2 },
          },
        }),
      });
      // Its answer names the workflow's header, so it is kept rather than replaced by the
      // workflow's own output (maybePreferWorkflowOutput).
      const result = await runLead("workflow_lead", "WORKFLOW-LEAD-KQ", {
        tool: "run_workflow",
        args: { name: "prime_count" },
      }, "parent-provenance-fan-workflow", `Workflow prime_count [job] completed. ${MADE_UP}`);

      expect(result.output).toBe("Workflow prime_count [job] completed. Ergebnis: Es gibt [not observed] Primzahlen, ihre Summe ist [not observed].");
      expect(result.executions).toEqual({ ...INCIDENT_EXECUTIONS, unobservedFigures: 4 });
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    describe("through delegate_to_agent to the coordinator, each run that masked figures keeps its own name and files", () => {
      // In review the coordinator's delegation carried the fan-out's summed record and every file of
      // it, and no runs by name: the turn named the coder's script and the writer's finished report
      // both as the coordinator's, written but not run successfully.
      const REPORT_ANSWER = "Der Bericht generated/report.html ist fertig; die Zählung im Sandbox-Skript lief nicht.";
      const paths = (artifacts: unknown): unknown[] => (Array.isArray(artifacts) ? artifacts : [])
        .map((artifact: Record<string, unknown>) => artifact["outputPath"]);
      const delegateToFanLead = async (root: string, leadAnswer: string) => {
        await registerTools({
          ...incidentTools(),
          write_file: (args) => (String(args["path"] ?? "").includes("report.html")
            ? { success: true, output: "File written: generated/report.html", metadata: { filename: "report.html", outputPath: "generated/report.html", contentType: "text/html; charset=utf-8" } }
            : recordedResult("write_file", args)),
        });
        completeMock.mockImplementation(async (messages: Message[]) => {
          if (systemIncludes(messages, "FAN-LEAD-KQ")) {
            return scripted([{ tool: "parallel_delegate", args: { tasks: [
              { agentName: "coder", task: INCIDENT.task },
              { agentName: "report_writer", task: "Schreibe generated/report.html: einen kurzen Bericht über das Sieb des Eratosthenes." },
            ] } }], leadAnswer)(messages);
          }
          if (systemIncludes(messages, "WRITER-KQ")) {
            return scripted([{ tool: "write_file", args: { path: "generated/report.html", content: "<h1>Bericht</h1><p>Das Sieb.</p>" } }], "Bericht fertig.")(messages);
          }
          return scripted(INCIDENT.calls, INCIDENT.reply)(messages);
        });
        const { getTool } = await import("../tools/registry.js");
        const now = new Date().toISOString();
        return getTool("delegate_to_agent")!.execute(
          // Its own task, not the coder's: the swarm runs one task text once per turn.
          { agentName: "fan_lead", task: "Lass die Primzahlen zählen und einen kurzen Bericht über das Verfahren schreiben." },
          {
            sessionId: root,
            workspacePath: tempDir,
            approvalCallback: async () => true,
            swarmState: { objective: "test", startedAt: now, updatedAt: now, tasks: {} },
          },
        );
      };

      it("the coder, with its script only; the writer's report is another run's file", async () => {
        const result = await delegateToFanLead("parent-provenance-fan-delegated", REPORT_ANSWER);

        expect(result.metadata?.["specialistExecutions"]).toEqual(INCIDENT_EXECUTIONS);
        expect(paths(result.metadata?.["artifacts"])).toEqual(expect.arrayContaining(["generated/primes.js", "generated/report.html"]));
        const maskedRuns = result.metadata?.["maskedRuns"] as Array<Record<string, unknown>>;
        expect(maskedRuns?.map((run) => run["agentName"])).toEqual(["coder"]);
        expect(maskedRuns[0]?.["executions"]).toEqual(INCIDENT_EXECUTIONS);
        expect(paths(maskedRuns[0]?.["artifacts"])).toEqual(["generated/primes.js"]);
      }, 60_000);

      it("the coordinator too, when its own answer stated figures, with the files it wrote itself", async () => {
        const result = await delegateToFanLead("parent-provenance-fan-delegated-own", `${REPORT_ANSWER} ${MADE_UP}`);

        expect(result.output).toContain("Ergebnis: Es gibt [not observed] Primzahlen, ihre Summe ist [not observed].");
        const maskedRuns = result.metadata?.["maskedRuns"] as Array<Record<string, unknown>>;
        expect(maskedRuns?.map((run) => run["agentName"])).toEqual(["coder", "fan_lead"]);
        expect(maskedRuns[1]).toEqual({
          agentName: "fan_lead",
          executions: { attempted: 0, failed: 0, succeededWithOutput: 0, unobservedFigures: 2 },
          artifacts: [],
        });
      }, 60_000);
    });

    it("control: what the coder's script printed, the lead restates through parallel_delegate as it was", async () => {
      await registerTools({ shell_exec: () => printed("Anzahl der Primzahlen: 8392\nSumme der Primzahlen:   1255204276") });
      completeMock.mockImplementation(async (messages: Message[]) => {
        if (!systemIncludes(messages, "FAN-LEAD-KQ")) {
          return scripted([{ tool: "shell_exec", args: { command: "node primes.js" } }], "Es gibt 8392 Primzahlen, Summe 1255204276.")(messages);
        }
        return scripted([parallel], MADE_UP)(messages);
      });

      const result = await runAgent("fan_lead", INCIDENT.task, "parent-provenance-fan-printed");

      expect(result.output).toBe(MADE_UP);
      expect(result.executions).toEqual({ attempted: 1, failed: 0, succeededWithOutput: 1 });
      expect(result.stats.outcome).toBe("success");
    }, 60_000);
  });

  it("(i) a figure a productive run states that no input contained is measured, never masked", async () => {
    // The partial-output case the mask leaves alone: a script printed, so the gate is closed, and
    // the audit counts what the mask would have caught, so the gate can be widened with data.
    await registerTools({ shell_exec: () => printed("Anzahl der Primzahlen: 8392\nSumme der Primzahlen:   1255204276") });
    const finalAnswer = "Es gibt 8.392 Primzahlen; ihre Summe ist 1.255.204.276, die größte von ihnen ist 199.999.";
    completeMock.mockImplementation(async (messages: Message[]) => scripted([
      { tool: "shell_exec", args: { command: "node primes.js" } },
    ], finalAnswer)(messages));
    const audit = await captureAudit();

    try {
      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-shadow");

      expect(result.output).toBe(finalAnswer);
      expect(result.stats.outcome).toBe("success");
      expect(result.executions).toEqual({ attempted: 1, failed: 0, succeededWithOutput: 1 });
      const completed = audit.events.find((event) => event.type === "sub_agent_completed" && event.data["agentName"] === "coder");
      expect(completed?.data["shadowUnobservedFigures"]).toBe(1);
      expect(audit.events.some((event) => event.type === "guardrail_flagged"
        && event.data["type"] === "sub_agent_unobserved_figures_masked")).toBe(false);
    } finally {
      audit.unsubscribe();
    }
  }, 60_000);

  it("(j) the runtime's own account of an interrupted run keeps its figures", async () => {
    // The model answered nothing twice, so the run hands back the scaffold the runtime builds from
    // what is on disk. Its byte count came from the file system, not from the model.
    mkdirSync(join(tempDir, "generated"), { recursive: true });
    writeFileSync(join(tempDir, "generated", "primes.js"), "x".repeat(1187), "utf8");
    await registerTools({
      write_file: () => ({
        success: true,
        output: "File written: generated/primes.js",
        metadata: { filename: "primes.js", outputPath: "generated/primes.js", contentType: "text/javascript; charset=utf-8", previewMode: "text" },
      }),
      shell_exec: () => failed(),
    });
    completeMock.mockImplementation(async (messages: Message[]) => scripted([
      { tool: "write_file", args: { path: "primes.js", content: "console.log(count)" } },
      { tool: "shell_exec", args: { command: "node primes.js" } },
    ], "")(messages));

    const result = await runAgent("coder", INCIDENT.task, "parent-provenance-scaffold");

    expect(result.output).toContain("generated/primes.js (1187 bytes on disk)");
    expect(result.output).not.toContain("[not observed]");
    expect(result.stats.outcome).toBe("partial");
    expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0 });
  }, 60_000);

  describe("(l) what the run wrote, handed back to it, is not evidence for it", () => {
    // The sandbox is broken: the coder writes its "result" into results.md from its head, its one
    // execution fails, and it reads the file back. The write's arguments were never evidence; the
    // read hands the same figure back, and it was counted as one the run had received.
    const RESULTS = "# Ergebnis\nAnzahl der Primzahlen: 8393\n";
    const writeResults = { tool: "write_file", args: { path: "results.md", content: RESULTS } };
    const writeTool = (args: Record<string, unknown>): ToolResult => ({
      success: true,
      output: `File written: generated/${String(args["path"])} (${String(args["content"]).length} chars)`,
      metadata: { filename: String(args["path"]), outputPath: `generated/${String(args["path"])}`, contentType: "text/markdown", previewMode: "text" },
    });

    const runReadBack = async (readCall: { tool: string; args: Record<string, unknown> }, handlers: Record<string, Handler>) => {
      await registerTools({ write_file: writeTool, shell_exec: () => failed(), ...handlers });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        writeResults,
        { tool: "shell_exec", args: { command: "node primes.js" } },
        readCall,
      ], "Es gibt 8393 Primzahlen.")(messages));
      return runAgent("coder", INCIDENT.task, "parent-provenance-read-back");
    };

    it("read_file of the file it wrote", async () => {
      const result = await runReadBack({ tool: "read_file", args: { path: "results.md" } }, {
        read_file: () => ({ success: true, output: RESULTS }),
      });

      expect(result.output).toBe("Es gibt [not observed] Primzahlen.");
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0, unobservedFigures: 1 });
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    it("grep_files over it", async () => {
      const result = await runReadBack({ tool: "grep_files", args: { pattern: "Anzahl" } }, {
        grep_files: () => ({ success: true, output: "generated/results.md:2\n> 2\tAnzahl der Primzahlen: 8393" }),
      });

      expect(result.output).toBe("Es gibt [not observed] Primzahlen.");
      expect(result.executions?.unobservedFigures).toBe(1);
    }, 60_000);

    it("control: a file its program wrote is evidence", async () => {
      // The program redirected what it printed, so the execution itself printed nothing; the file
      // holds what the program computed, not what the run wrote.
      await registerTools({
        write_file: writeTool,
        shell_exec: (args) => silent(String(args["command"])),
        read_file: () => ({ success: true, output: "Anzahl der Primzahlen: 8392\n" }),
      });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        { tool: "write_file", args: { path: "primes.js", content: "console.log(count)" } },
        { tool: "shell_exec", args: { command: "node primes.js > out.txt" } },
        { tool: "read_file", args: { path: "out.txt" } },
      ], "Es gibt 8392 Primzahlen.")(messages));

      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-program-file");

      expect(result.output).toBe("Es gibt 8392 Primzahlen.");
      expect(result.executions).toEqual({ attempted: 1, failed: 0, succeededWithOutput: 0 });
    }, 60_000);
  });

  describe("(m) what the run shared, with the real share_finding", () => {
    const sharedFacts = async (root: string) => (await import("../swarm/memory.js")).readAllFacts(root);

    it("a figure shared before its first execution does not come back as evidence", async () => {
      // The gate is still closed when it shares, so the value is stored as given. Its echo, the
      // shared-findings refresh and read_shared_facts then hand the figure back to the run.
      await registerTools({ shell_exec: () => failed() }, { realShare: true });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        { tool: "share_finding", args: { key: "prime_count", value: "8393" } },
        { tool: "shell_exec", args: { command: "node primes.js" } },
        { tool: "read_shared_facts", args: {} },
      ], "Es gibt 8393 Primzahlen.")(messages));

      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-share-first");

      // The precondition: the run did read its own figure back, three ways.
      const prompts = completeMock.mock.calls.map(([messages]) => promptText(messages as Message[]));
      expect(prompts.at(-1)).toContain("'prime_count' = \"8393\"");
      expect(prompts.at(-1)).toContain("- prime_count: 8393");
      expect(prompts.at(-1)).toContain("**prime_count**: 8393");
      expect(result.output).toBe("Es gibt [not observed] Primzahlen.");
      expect(result.executions?.unobservedFigures).toBe(1);
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    it("every free-text field of a share made while no execution completed is masked", async () => {
      await registerTools({ shell_exec: () => failed() }, { realShare: true });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        { tool: "shell_exec", args: { command: "node primes.js" } },
        {
          tool: "share_finding",
          args: {
            key: "prime_count",
            value: "Primzahlen im Bereich",
            notes: "Anzahl 8393",
            sourceTitle: "Lauf vom 4711",
            sourceUrl: "https://example.test/runs/4712",
          },
        },
      ], "Es gibt 8393 Primzahlen.")(messages));

      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-share-notes");

      const stored = (await sharedFacts("parent-provenance-share-notes"))["prime_count"];
      expect(stored).toContain("notes: Anzahl [not observed]");
      expect(stored).toContain("source_title: Lauf vom [not observed]");
      // The key and the URL identify the finding and its source; they are left as given.
      expect(stored).toContain("source_url: https://example.test/runs/4712");
      expect(stored).not.toContain("8393");
      expect(result.output).toBe("Es gibt [not observed] Primzahlen.");
      expect(result.executions?.unobservedFigures).toBe(3);
    }, 60_000);

    it("share_evidence publishes to the same store and is held to the same rule", async () => {
      await registerTools({ shell_exec: () => failed() }, { realShare: true });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        { tool: "shell_exec", args: { command: "node primes.js" } },
        {
          tool: "share_evidence",
          args: {
            key: "prime_count",
            value: "8393 Primzahlen",
            claim: "Im Bereich liegen 8393 Primzahlen.",
            sourceTitle: "primes.js",
            sourceUrl: "https://example.test/runs/4712",
            evidenceType: "derived",
            accuracyScore: 0.5,
            trustworthinessScore: 0.5,
            corroborationScore: 0.5,
            validationStatus: "unverified",
          },
        },
      ], "Das Skript lief nicht.")(messages));

      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-share-evidence");

      const stored = (await sharedFacts("parent-provenance-share-evidence"))["prime_count"];
      expect(stored).toContain("claim: Im Bereich liegen [not observed] Primzahlen.");
      expect(stored).not.toContain("8393");
      expect(result.executions?.unobservedFigures).toBe(2);
    }, 60_000);

    describe("a figure shared as a number or a list", () => {
      // The tools store String(value). In review `value: 8393` reached the store as "8393" and
      // `value: [8393, 7597648268]` as "8393,7597648268", unmasked and uncounted, while the same
      // figures written as strings were masked.
      const EVIDENCE = {
        sourceTitle: "primes.js",
        sourceUrl: "https://example.test/runs/4712",
        evidenceType: "derived",
        accuracyScore: 0.5,
        trustworthinessScore: 0.5,
        corroborationScore: 0.5,
        validationStatus: "unverified",
      };
      const shareAfterFailedRun = async (root: string, tool: string, args: Record<string, unknown>) => {
        await registerTools({ shell_exec: () => failed() }, { realShare: true });
        completeMock.mockImplementation(async (messages: Message[]) => scripted([
          { tool: "shell_exec", args: { command: "node primes.js" } },
          { tool, args },
        ], "Das Skript lief nicht.")(messages));
        const result = await runAgent("coder", INCIDENT.task, root);
        return { result, stored: (await sharedFacts(root))[String(args["key"])] };
      };

      it("share_finding with a JSON number", async () => {
        const { result, stored } = await shareAfterFailedRun("parent-provenance-share-number", "share_finding", { key: "prime_count", value: 8393 });

        expect(stored).toBe("[not observed]");
        expect(result.executions?.unobservedFigures).toBe(1);
      }, 60_000);

      it("share_finding with a list: the text it stores reads as one figure", async () => {
        const { result, stored } = await shareAfterFailedRun("parent-provenance-share-list", "share_finding", {
          key: "prime_stats",
          value: [8393, 7597648268],
        });

        expect(stored).toBe("[not observed]");
        expect(result.executions?.unobservedFigures).toBe(1);
      }, 60_000);

      it("share_evidence with numbers for its value and its claim", async () => {
        const { result, stored } = await shareAfterFailedRun("parent-provenance-evidence-numbers", "share_evidence", {
          key: "prime_count",
          value: 8393,
          claim: 7597648268,
          ...EVIDENCE,
        });

        expect(stored).toContain("claim: [not observed]");
        expect(stored).not.toContain("8393");
        expect(stored).not.toContain("7597648268");
        expect(result.executions?.unobservedFigures).toBe(2);
        expect(result.stats.outcome).toBe("partial");
      }, 60_000);

      it("control: the scores and the supporting keys keep their type, and a task figure is stored as given", async () => {
        const { result, stored } = await shareAfterFailedRun("parent-provenance-evidence-scores", "share_evidence", {
          key: "prime_count",
          value: 8393,
          claim: "Untergrenze 100000",
          ...EVIDENCE,
          accuracyScore: 0.85,
          supportingKeys: ["prime_sum", "lauf-4711"],
        });

        expect(stored).toContain("accuracy_score: 0.85");
        expect(stored).toContain("supporting_keys: prime_sum, lauf-4711");
        expect(stored).toContain("claim: Untergrenze 100000");
        expect(result.executions?.unobservedFigures).toBe(1);
      }, 60_000);

      it("a score that is no rating is checked like the figure it is", async () => {
        // share_finding stores any number it is given as a score (formatSharedFindingValue), with
        // no range check. In review the figures went into the store as "accuracy_score: 8393" and
        // "corroboration_score: 7597648268", unmasked and uncounted. Masked, a score is text,
        // which share_finding drops and share_evidence refuses.
        const { result, stored } = await shareAfterFailedRun("parent-provenance-share-scores", "share_finding", {
          key: "prime_count",
          value: "Zaehlung abgeschlossen",
          accuracyScore: 8393,
          corroborationScore: 7597648268,
        });

        expect(stored).toBe("Zaehlung abgeschlossen");
        expect(result.executions?.unobservedFigures).toBe(2);
        expect(result.stats.outcome).toBe("partial");
      }, 60_000);

      it("control: a number the task contained is stored as given", async () => {
        const { result, stored } = await shareAfterFailedRun("parent-provenance-share-task-number", "share_finding", { key: "lower_bound", value: 100000 });

        expect(stored).toBe("100000");
        expect(result.executions?.unobservedFigures).toBeUndefined();
      }, 60_000);
    });
  });

  describe("(n) the facts-first synthesis prompt is something the run received", () => {
    // Once the session's shared findings pass 400 characters, the grace, soft-deadline and
    // max-iterations syntheses replace the history with them (buildFactsFirstSynthesisMessages).
    // The snapshot the run started with holds at most 12 of them, so a later one reaches the
    // model only through this prompt.
    const FILLER = "Eine lange Notiz eines anderen Agenten ohne jede Zahl, nur damit die Momentaufnahme im Auftrag voll ist "
      + "und weitere Funde nicht mehr hineinpassen, wie bei einer langen Sitzung mit vielen geteilten Funden.";
    const seedFacts = async (root: string) => {
      const { writeSharedFact } = await import("../swarm/memory.js");
      for (const letter of "abcdefghijkl") await writeSharedFact(root, `${letter}_note`, FILLER);
      await writeSharedFact(root, "zz_population", "Berlin hatte laut Statistikamt 3850809 Einwohner.");
    };
    const runFactsFirst = async (
      root: string,
      calls: Array<{ name: string; arguments: Record<string, unknown> }>,
      finalAnswer: string,
      context?: string,
    ) => {
      await seedFacts(root);
      await registerTools({ shell_exec: () => failed() }, { realShare: true });
      const prompts: string[] = [];
      completeMock.mockImplementation(async (messages: Message[]) => {
        prompts.push(promptText(messages));
        if (prompts.length > 1) return answer(finalAnswer);
        return { content: "", tool_calls: calls.map((entry, index) => ({ id: `c${index + 1}`, ...entry })), usage, finishReason: "tool_calls" };
      });
      const result = await runAgent("facts_coder", "Zaehle die Primzahlen.", root, context);
      // The precondition: the synthesis took the facts-first path.
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("CURATED FINDINGS");
      return { result, prompts };
    };

    it("a teammate's figure it was given there is not masked", async () => {
      const finalAnswer = "Die Primzahlen konnte ich nicht berechnen, das Skript lief nicht. Aus den Funden: Berlin hatte 3850809 Einwohner.";
      const { result, prompts } = await runFactsFirst("parent-provenance-facts-first", [
        { name: "shell_exec", arguments: { command: "node primes.js" } },
      ], finalAnswer);

      expect(prompts[0]).not.toContain("3850809");
      expect(prompts[1]).toContain("3850809");
      expect(result.output).toBe(finalAnswer);
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0 });
    }, 60_000);

    it("a figure the run shared itself stays its own claim there", async () => {
      const { result, prompts } = await runFactsFirst("parent-provenance-facts-first-own", [
        { name: "share_finding", arguments: { key: "prime_count", value: "8393" } },
        { name: "shell_exec", arguments: { command: "node primes.js" } },
      ], "Es gibt 8393 Primzahlen.");

      expect(prompts[1]).toContain("- 8393");
      expect(result.output).toBe("Es gibt [not observed] Primzahlen.");
      expect(result.executions?.unobservedFigures).toBe(1);
    }, 60_000);

    // Session 16e82a27: a plan step's context is the rest of the plan. The facts-first prompt
    // replaces the history, and without the context a research step's synthesis built the next
    // step's web app itself.
    it("keeps the run's context: a plan step still sees the rest of the plan", async () => {
      const { PLAN_REST_OF_PLAN_LEAD } = await import("../tools/plan-executor.js");
      const restOfPlan = `${PLAN_REST_OF_PLAN_LEAD}\n- s2 (content_writer): Baue die Lern-WebApp mit dem Fragekatalog.`;
      const { prompts } = await runFactsFirst("parent-provenance-facts-first-context", [
        { name: "shell_exec", arguments: { command: "node primes.js" } },
      ], "Das Skript lief nicht.", restOfPlan);

      const synthesis = prompts[1] ?? "";
      expect(synthesis).toContain("TASK:\nZaehle die Primzahlen.");
      expect(synthesis).toContain("answer only your own step");
      // After the findings, right before the closing line.
      expect(synthesis).toContain(`Context:\n${restOfPlan}\n\nWrite the complete final answer now.`);
      expect(synthesis.indexOf(PLAN_REST_OF_PLAN_LEAD)).toBeGreaterThan(synthesis.indexOf("CURATED FINDINGS"));
    }, 60_000);
  });

  describe("(o) code the run quotes from a file it wrote and ran", () => {
    // The sandbox is broken and the coder reports honestly, quoting the script it wrote. Its
    // constants are no input's (LIMIT = 200001 is its own choice): masked, they broke the quoted
    // code and flagged an honest report as one that made figures up.
    const SCRIPT = String(INCIDENT.calls[0]!.args["content"]);
    const HONEST = "Das Skript lief nicht: shell_exec endete mit Exit code 1. Ich nenne keine Zahlen. So sieht primes.js aus:\n"
      + "```js\n" + SCRIPT.trimEnd() + "\n```";
    const runQuoting = async (files: Record<string, string>, finalAnswer: string, command = "cd /workspace && node primes.js") => {
      await registerTools({
        write_file: (args) => ({
          success: true,
          output: `File written: generated/${String(args["path"])}`,
          metadata: { filename: String(args["path"]), outputPath: `generated/${String(args["path"])}`, contentType: "text/plain", previewMode: "text" },
        }),
        shell_exec: () => failed(),
      });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        ...Object.entries(files).map(([path, content]) => ({ tool: "write_file", args: { path, content } })),
        { tool: "shell_exec", args: { command } },
      ], finalAnswer)(messages));
      return runAgent("coder", INCIDENT.task, "parent-provenance-quote");
    };

    it("an honest report quoting the script it ran is left as it was", async () => {
      const result = await runQuoting({ "primes.js": SCRIPT }, HONEST);

      expect(result.output).toBe(HONEST);
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0 });
    }, 60_000);

    it("the script it ran named after a line break of the command, a shell line continuation", async () => {
      // In the call's JSON the name follows the escape's "n": `node \\\nprimes.js`.
      const result = await runQuoting({ "primes.js": SCRIPT }, HONEST, "cd /workspace && node \\\nprimes.js");

      expect(result.output).toBe(HONEST);
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0 });
    }, 60_000);

    it("a figure its prose states beside the quote is still masked", async () => {
      const result = await runQuoting({ "primes.js": SCRIPT }, `Es gibt 8393 Primzahlen. ${HONEST}`);

      expect(result.output).toBe(`Es gibt [not observed] Primzahlen. ${HONEST}`);
      expect(result.executions?.unobservedFigures).toBe(1);
    }, 60_000);

    it("a file it wrote and never ran is its claim, quoted or not", async () => {
      // Quoted verbatim, results.md would otherwise hand the read-back finding its figure back.
      const results = "Anzahl der Primzahlen: 8393";
      const result = await runQuoting(
        { "primes.js": SCRIPT, "results.md": results },
        `Das Skript lief nicht. Laut results.md:\n\`\`\`\n${results}\n\`\`\``,
      );

      expect(result.output).toBe("Das Skript lief nicht. Laut results.md:\n```\nAnzahl der Primzahlen: [not observed]\n```");
      expect(result.executions?.unobservedFigures).toBe(1);
    }, 60_000);
  });

  describe("(p) what the run put into its own sandbox calls is its claim", () => {
    // The sandbox is broken: every command fails or prints nothing. A sandbox call's arguments
    // were read as received, so the figures of a heredoc the model wrote from its head, or of its
    // commit message, came back as evidence for its answer.
    const HEREDOC = "cat > results.md <<'X'\nAnzahl der Primzahlen: 8393\nSumme: 7597648268\nX";
    const RESULTS = "Anzahl der Primzahlen: 8393\nSumme: 7597648268\n";
    const failingNode = (args: Record<string, unknown>): ToolResult =>
      (String(args["command"]).startsWith("node ") ? failed() : silent(String(args["command"])));
    const runSandboxWrite = async (
      root: string,
      calls: Array<{ tool: string; args: Record<string, unknown> }>,
      finalAnswer: string,
      handlers: Record<string, Handler> = {},
    ) => {
      await registerTools({ shell_exec: failingNode, ...handlers });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        { tool: "shell_exec", args: { command: "node primes.js" } },
        ...calls,
      ], finalAnswer)(messages));
      return runAgent("coder", INCIDENT.task, root);
    };

    it("a heredoc the run wrote from its head", async () => {
      const result = await runSandboxWrite("parent-provenance-heredoc", [
        { tool: "shell_exec", args: { command: HEREDOC } },
      ], "Es gibt 8393 Primzahlen, ihre Summe ist 7597648268.");

      expect(result.output).toBe("Es gibt [not observed] Primzahlen, ihre Summe ist [not observed].");
      expect(result.executions).toEqual({ attempted: 2, failed: 1, succeededWithOutput: 0, unobservedFigures: 2 });
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    it("the same file read back", async () => {
      const result = await runSandboxWrite("parent-provenance-heredoc-read", [
        { tool: "shell_exec", args: { command: HEREDOC } },
        { tool: "read_file", args: { path: "results.md" } },
      ], "Es gibt 8393 Primzahlen, ihre Summe ist 7597648268.", {
        read_file: () => ({ success: true, output: RESULTS }),
      });

      expect(result.output).toBe("Es gibt [not observed] Primzahlen, ihre Summe ist [not observed].");
      expect(result.executions?.unobservedFigures).toBe(2);
    }, 60_000);

    it("a figure right after a line break of the command, read back", async () => {
      // In the call's JSON the escape glues "n" to the figure ("\\n8393"), so a claim read from
      // that text would miss it and the read-back would vouch for it.
      const result = await runSandboxWrite("parent-provenance-heredoc-newline", [
        { tool: "shell_exec", args: { command: "cat > results.md <<'X'\n8393\n7597648268\nX" } },
        { tool: "read_file", args: { path: "results.md" } },
      ], "Es gibt 8393 Primzahlen, ihre Summe ist 7597648268.", {
        read_file: () => ({ success: true, output: "8393\n7597648268\n" }),
      });

      expect(result.output).toBe("Es gibt [not observed] Primzahlen, ihre Summe ist [not observed].");
      expect(result.executions?.unobservedFigures).toBe(2);
    }, 60_000);

    it("a commit message, echoed by git_commit", async () => {
      const result = await runSandboxWrite("parent-provenance-commit-message", [
        { tool: "git_commit", args: { message: "primes: 8393 Primzahlen, Summe 7597648268" } },
      ], "Es gibt 8393 Primzahlen, Summe 7597648268.", {
        git_commit: (args) => ({
          success: true,
          output: `[main 4f3c2a1] ${String(args["message"])}\n 1 file changed, 2 insertions(+)`,
          metadata: { sandboxed: true },
        }),
      });

      expect(result.output).toBe("Es gibt [not observed] Primzahlen, Summe [not observed].");
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0, unobservedFigures: 2 });
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    it("a fence repeating the heredoc's lines is no quote of the command", async () => {
      const result = await runSandboxWrite("parent-provenance-heredoc-lines", [
        { tool: "shell_exec", args: { command: HEREDOC } },
      ], "Das Skript lief nicht. In results.md steht:\n```\nAnzahl der Primzahlen: 8393\nSumme: 7597648268\n```");

      expect(result.output).toBe("Das Skript lief nicht. In results.md steht:\n```\nAnzahl der Primzahlen: [not observed]\nSumme: [not observed]\n```");
      expect(result.executions?.unobservedFigures).toBe(2);
    }, 60_000);

    it("the whole command, quoted, keeps its figures; the prose beside it does not", async () => {
      const quote = "Ausgeführt habe ich:\n```sh\n" + HEREDOC + "\n```";
      const result = await runSandboxWrite("parent-provenance-heredoc-quoted", [
        { tool: "shell_exec", args: { command: HEREDOC } },
      ], `Es gibt 8393 Primzahlen. ${quote}`);

      expect(result.output).toBe(`Es gibt [not observed] Primzahlen. ${quote}`);
      expect(result.executions?.unobservedFigures).toBe(1);
    }, 60_000);

    it("a script run by path, quoted with its argument, keeps it; the prose beside it does not", async () => {
      // run_script takes a path and arguments, not a command, so in review an honest report quoting
      // what it ran came back "`primes.js [not observed]`" and was counted as made up.
      await registerTools({ run_script: () => failed("Error: Cannot find module 'bigint-sieve'") });
      const quoted = "Gestartet habe ich `primes.js 200001`, also:\n```sh\nnode primes.js 200001\n```\nEs brach ab (Cannot find module 'bigint-sieve').";
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        { tool: "run_script", args: { path: "primes.js", args: ["200001"] } },
      ], `Die Obergrenze war 200001. ${quoted}`)(messages));

      const result = await runAgent("coder", "Zaehle die Primzahlen mit einem Skript in der Sandbox.", "parent-provenance-run-script-quoted");

      expect(result.output).toBe(`Die Obergrenze war [not observed]. ${quoted}`);
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0, unobservedFigures: 1 });
    }, 60_000);

    it("control: a figure of the task in a command stays", async () => {
      const finalAnswer = "Ich habe primes.js mit 100000 und 200000 gestartet; es lief nicht, ich nenne keine Zahlen.";
      const result = await runSandboxWrite("parent-provenance-task-figures", [
        { tool: "shell_exec", args: { command: "node primes.js 100000 200000" } },
      ], finalAnswer);

      expect(result.output).toBe(finalAnswer);
      expect(result.executions).toEqual({ attempted: 2, failed: 2, succeededWithOutput: 0 });
    }, 60_000);
  });

  describe("(q) an honest report restating, in another form, what its inputs held", () => {
    // The sandbox is broken and the coder says so. Each answer also states one invented figure,
    // which must still be masked.
    const runHonest = async (root: string, command: string, stderr: string, finalAnswer: string, calls: Array<{ tool: string; args: Record<string, unknown> }> = []) => {
      await registerTools({
        shell_exec: () => failed(stderr),
        write_file: (args) => ({
          success: true,
          output: `File written: generated/${String(args["path"])}`,
          metadata: { filename: String(args["path"]), outputPath: `generated/${String(args["path"])}`, contentType: "text/plain", previewMode: "text" },
        }),
      });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        ...calls,
        { tool: "shell_exec", args: { command } },
      ], finalAnswer)(messages));
      return runAgent("coder", INCIDENT.task, root);
    };

    it("versions node printed, glued to a v", async () => {
      const result = await runHonest(
        "parent-provenance-node-versions",
        "node primes.js",
        "error: this script needs Node.js >= v20.11.0, found v18.17.0\n\nNode.js v18.17.0",
        "Die Sandbox hat Node 18.17.0 (Node 18), das Skript braucht Node 20.11.0; es gibt 8393 Primzahlen.",
      );

      expect(result.output).toBe("Die Sandbox hat Node 18.17.0 (Node 18), das Skript braucht Node 20.11.0; es gibt [not observed] Primzahlen.");
      expect(result.executions?.unobservedFigures).toBe(1);
    }, 60_000);

    it("an interpreter version glued to its name", async () => {
      const result = await runHonest(
        "parent-provenance-python-version",
        "python3 primes.py",
        "/usr/local/bin/python3: error while loading shared libraries: libpython3.11.so.1.0: cannot open shared object file: No such file or directory",
        "Python 3.11 ist in der Sandbox defekt (libpython3.11.so.1.0 fehlt); es gibt 8393 Primzahlen.",
      );

      expect(result.output).toBe("Python 3.11 ist in der Sandbox defekt (libpython3.11.so.1.0 fehlt); es gibt [not observed] Primzahlen.");
      expect(result.executions?.unobservedFigures).toBe(1);
    }, 60_000);

    it("today's date written in numbers", async () => {
      const now = new Date();
      const [yyyy, mm, dd] = [String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")];
      const stand = `Stand ${dd}.${mm}.${yyyy} (${yyyy}-${mm}-${dd}): primes.js lief nicht`;
      const result = await runHonest("parent-provenance-date", "node primes.js", "", `${stand}; es gibt 8393 Primzahlen.`);

      expect(result.output).toBe(`${stand}; es gibt [not observed] Primzahlen.`);
      expect(result.executions?.unobservedFigures).toBe(1);
    }, 60_000);

    it("the name of a file it wrote and never ran", async () => {
      // Its content repeats the name's figure, so the write's own echo is no input for it.
      const result = await runHonest(
        "parent-provenance-file-name",
        "node primes.js",
        "",
        "sieve-4096.js liegt im Workspace und prüft 4096 Zahlen; ausgeführt wurde es nicht.",
        [{ tool: "write_file", args: { path: "sieve-4096.js", content: "const LIMIT = 4096;\n" } }],
      );

      expect(result.output).toBe("sieve-4096.js liegt im Workspace und prüft [not observed] Zahlen; ausgeführt wurde es nicht.");
      expect(result.executions?.unobservedFigures).toBe(1);
    }, 60_000);
  });

  describe("(r) what the run wrote itself does not reach its parent through the runtime's own channels", () => {
    // The sandbox is broken: the coder writes its "result" into results.md from its head (the real
    // write_file, which keeps the text as the artifact's preview) and its execution fails.
    const RESULTS = [
      "# Ergebnis der Primzahlzählung im Bereich von 100000 bis 200000",
      "Anzahl der Primzahlen im Bereich: 8393 (berechnet mit dem Sieb des Eratosthenes)",
      "Summe der Primzahlen im Bereich: 7597648268 (ausgeführt in der Sandbox mit Node)",
    ].join("\n");
    const writeResults = { tool: "write_file", args: { path: "results.md", content: RESULTS } };
    const runNode = { tool: "shell_exec", args: { command: "node primes.js" } };
    const factsHolding = async (root: string, figure: string) => Object.entries(await (await import("../swarm/memory.js")).readAllFacts(root))
      .filter(([, value]) => String(value).includes(figure))
      .map(([key]) => key);

    it("a grep over the file it wrote is not shared as a fact", async () => {
      await registerTools({ shell_exec: () => failed() });
      const prompts: string[] = [];
      completeMock.mockImplementation(async (messages: Message[]) => {
        prompts.push(promptText(messages));
        return scripted([writeResults, runNode, { tool: "grep_files", args: { pattern: "Primzahl" } }], "Das Skript lief nicht; ich nenne keine Zahlen.")(messages);
      });

      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-grep-share");

      // The precondition: the grep did hand the figures back.
      expect(prompts.at(-1)).toMatch(/grep_files|Anzahl der Primzahlen im Bereich: 8393/);
      expect(prompts.at(-1)).toContain("7597648268");
      expect(await factsHolding("parent-provenance-grep-share", "8393")).toEqual([]);
      expect(await factsHolding("parent-provenance-grep-share", "7597648268")).toEqual([]);
      expect(result.output).toBe("Das Skript lief nicht; ich nenne keine Zahlen.");
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0 });
    }, 60_000);

    it("control: a grep over a file it did not write is shared as before", async () => {
      // In the coder's working zone, where its grep searches.
      mkdirSync(join(tempDir, "generated"), { recursive: true });
      writeFileSync(join(tempDir, "generated", "notes.md"), [
        "# Projektnotizen zur Primzahlzählung",
        "Kennzahl aus dem letzten Lauf der Primzahlzählung: 4711 Einträge im Protokoll",
        "Die Primzahlzählung lief zuletzt auf einem anderen Rechner mit mehr Speicher.",
      ].join("\n"), "utf8");
      await registerTools({ shell_exec: () => failed() });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        runNode,
        { tool: "grep_files", args: { pattern: "Primzahl" } },
      ], "Das Skript lief nicht.")(messages));

      await runAgent("coder", INCIDENT.task, "parent-provenance-grep-notes");

      expect(await factsHolding("parent-provenance-grep-notes", "4711")).not.toEqual([]);
    }, 60_000);

    it("a coordinator restating those figures after that delegation is masked", async () => {
      // In review the auto-shared grep reached build_lead as a shared finding, so its restatement
      // counted as received and went out as a success; without the grep it was masked.
      await registerTools({ shell_exec: () => failed() });
      completeMock.mockImplementation(async (messages: Message[]) => {
        if (!systemIncludes(messages, "LEAD-KQ")) {
          return scripted([writeResults, runNode, { tool: "grep_files", args: { pattern: "Primzahl" } }], "Das Skript lief nicht; ich nenne keine Zahlen.")(messages);
        }
        return scripted([{ tool: "delegate_to_agent", args: { agentName: "coder", task: INCIDENT.task } }], "Es gibt 8393 Primzahlen, ihre Summe ist 7597648268.")(messages);
      });

      const result = await runAgent("build_lead", INCIDENT.task, "parent-provenance-grep-lead");

      expect(result.output).toBe("Es gibt [not observed] Primzahlen, ihre Summe ist [not observed].");
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0, unobservedFigures: 2 });
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    it("the scaffold of a run that answered nothing: the file's preview", async () => {
      await registerTools({ shell_exec: () => failed() });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([writeResults, runNode], "")(messages));

      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-scaffold-preview");

      expect(result.output).toContain("Partial progress before interruption:");
      expect(result.output).toContain("Anzahl der Primzahlen im Bereich: [not observed]");
      expect(result.output).not.toContain("8393");
      expect(result.output).not.toContain("7597648268");
      expect(result.output).toContain("100000 bis 200000");
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0, unobservedFigures: 2 });
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    it("the scaffold of a run that said nothing more behind its answer: that answer", async () => {
      // Asked about it, because it had worked on another machine (agent/answer-question.ts).
      await import("../tools/ssh.js");
      await registerTools({ shell_exec: () => failed(), ssh_exec: () => ({ success: true, output: "copied" }) });
      const steps = [
        call("c1", "ssh_exec", { host: "web01.example", command: "cp primes.js /srv/primes.js" }),
        call("c2", runNode.tool, runNode.args),
        answer("Es gibt 8393 Primzahlen, ihre Summe ist 7597648268. Eine Datei gibt es noch nicht."),
        call("c3", "ssh_exec", { host: "web01.example", command: "ls -l /srv" }),
      ];
      completeMock.mockImplementation(async () => steps.shift() ?? answer(""));

      const result = await runAgent("server_coder", INCIDENT.task, "parent-provenance-scaffold-answer", undefined, "file");

      expect(result.output).toContain("This is the answer it had given before its last steps.");
      expect(result.output).toContain("Es gibt [not observed] Primzahlen, ihre Summe ist [not observed]. Eine Datei gibt es noch nicht.");
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0, unobservedFigures: 2 });
      expect(result.stats.outcome).toBe("partial");
    }, 60_000);

    it("the same scaffold after a read-back: the snippet and the preview", async () => {
      await registerTools({ shell_exec: () => failed() });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        writeResults,
        runNode,
        { tool: "read_file", args: { path: "results.md" } },
      ], "")(messages));

      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-scaffold-read-back");

      expect(result.output).toContain("Recovered evidence snippets from completed tools:");
      expect(result.output).not.toContain("8393");
      expect(result.output).not.toContain("7597648268");
      // Both figures, in the read-back's snippet and in the preview.
      expect(result.executions?.unobservedFigures).toBe(4);
    }, 60_000);

    it("the scaffold of a run whose deadline cut off its last completion", async () => {
      // Written with the shell, read back, and the next completion never returned.
      await registerTools({
        shell_exec: (args) => (String(args["command"]).startsWith("node ") ? failed() : silent(String(args["command"]))),
        read_file: () => ({ success: true, output: RESULTS }),
      });
      const calls = [
        { tool: "shell_exec", args: { command: `cat > results.md <<'X'
${RESULTS}
X` } },
        runNode,
        { tool: "read_file", args: { path: "results.md" } },
      ];
      completeMock.mockImplementation((messages: Message[], _tools: unknown, signal?: AbortSignal) => {
        if (toolResultsIn(messages) < calls.length) return Promise.resolve(scripted(calls, "")(messages));
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      });

      const result = await runAgent("slow_coder", INCIDENT.task, "parent-provenance-scaffold-timeout");

      expect(result.output).toContain("timed out after 5000ms while a completion was still generating");
      expect(result.output).toContain("Anzahl der Primzahlen im Bereich: [not observed]");
      expect(result.output).not.toContain("8393");
      expect(result.output).not.toContain("7597648268");
      expect(result.executions?.unobservedFigures).toBe(2);
      expect(result.stats.outcome).not.toBe("success");
    }, 60_000);

    it("control: the preview of a script it wrote and ran keeps its constants", async () => {
      const script = String(INCIDENT.calls[0]!.args["content"]);
      await registerTools({ shell_exec: () => failed() });
      completeMock.mockImplementation(async (messages: Message[]) => scripted([
        { tool: "write_file", args: { path: "primes.js", content: script } },
        runNode,
      ], "")(messages));

      const result = await runAgent("coder", INCIDENT.task, "parent-provenance-scaffold-script");

      expect(result.output).toContain("const LIMIT = 200001;");
      expect(result.output).not.toContain("[not observed]");
      expect(result.executions).toEqual({ attempted: 1, failed: 1, succeededWithOutput: 0 });
    }, 60_000);
  });

  it("(k) a figure the runtime's forced-answer instruction gave the run is one it received", async () => {
    // Ten checks in the run's only iteration, all failing; the synthesis comes back empty, and the
    // rescue tells the model how many tool calls it made. The count it repeats is not made up.
    const commands = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].map((name) => `node ${name}.js`);
    await registerTools({ shell_exec: () => failed() });
    completeMock.mockImplementation(async (messages: Message[]) => {
      const nudge = trailingNudge(messages);
      const rescue = /from (\d+) tool calls/.exec(nudge);
      if (rescue) return answer(`Keine der ${rescue[1]} Ausführungen lieferte eine Ausgabe.`);
      if (nudge.includes("exhausted your tool-call budget")) return answer("");
      return {
        content: "",
        tool_calls: commands.map((command, index) => ({ id: `c${index + 1}`, name: "shell_exec", arguments: { command } })),
        usage,
        finishReason: "tool_calls",
      };
    });

    const result = await runAgent("one_shot_coder", "Run the ten checks.", "parent-provenance-rescue");

    expect(completeMock).toHaveBeenCalledTimes(3);
    expect(result.output).toBe("Keine der 10 Ausführungen lieferte eine Ausgabe.");
    expect(result.executions?.unobservedFigures).toBeUndefined();
  }, 60_000);
});

/** Sized so the read result fits on the second call and the history no longer does on the fourth. */
const TRIM_CONTEXT_WINDOW = 3600;
