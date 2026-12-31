import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SwarmState, ToolContext } from "../tools/registry.js";
import { INCIDENT, INCIDENT_EXECUTIONS, INVENTED_FIGURES, MASKED_REPLY, recordedResult } from "./support/figure-provenance-incident.js";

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
 * A SPECIALIST'S FAILED CALLS REACH THE ORCHESTRATOR, RECOVERED OR NOT.
 *
 * Session f4ebf47b: image_creator called generate_image with the engine the user asked for, got a
 * 404, retried on the fast tier, and closed with a text that never mentioned the 404. The
 * orchestrator only had that text, and told the user the requested engine had drawn the picture.
 * The run's failed calls now travel up beside its text, for the frame to list them.
 */
type Message = { role: string; content?: string | null };
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const call = (id: string, name: string, args: Record<string, unknown>) =>
  ({ content: "", tool_calls: [{ id, name, arguments: args }], usage, finishReason: "tool_calls" });
const answer = (content: string) => ({ content, tool_calls: [], usage, finishReason: "stop" });
const toolResultsIn = (messages: Message[]) => messages.filter((m) => m.role === "tool").length;
const systemIncludes = (messages: Message[], marker: string) =>
  messages.some((m) => m.role === "system" && String(m.content ?? "").includes(marker));

const QWEN_404 = 'HTTP 404: no router for requested model "Qwen"';
const DRAW_FAILURE = { agent: "image_creator", tool: "generate_image", error: QWEN_404 };

/** The leaf of f4ebf47b: the requested engine 404s, the fast tier draws the picture. */
function drawLikeF4ebf47b(messages: Message[]) {
  const done = toolResultsIn(messages);
  if (done === 0) return call("g1", "generate_image", { prompt: "harbour at dusk", model: "Qwen" });
  if (done === 1) return call("g2", "generate_image", { prompt: "harbour at dusk", tier: "fast" });
  return answer("The image of the harbour at dusk is ready: generated/harbour.png");
}

describe("failed tool calls inside a delegated run", () => {
  let tempDir = "";

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "sai-specialist-failures-"));
    writeFileSync(join(tempDir, "starlingai.json"), JSON.stringify({
      workspacePath: tempDir,
      subAgents: {
        image_creator: {
          description: "Draws pictures.",
          systemPrompt: "LEAF-7F2 Draw what you are asked for.",
          tools: ["generate_image"],
          maxIterations: 6,
        },
        researcher: {
          description: "Finds sources on the web.",
          systemPrompt: "Research the question.",
          tools: ["web_fetch", "delete_file"],
          maxIterations: 6,
        },
        art_director: {
          description: "Coordinates picture work.",
          systemPrompt: "COORD-3K9 Hand the drawing to a specialist.",
          tools: ["delegate_to_agent"],
          maxIterations: 4,
        },
        diagram_designer: {
          description: "Draws Mermaid diagrams.",
          systemPrompt: "DIAG-5M1 Draw the diagram with generate_mermaid_diagram.",
          tools: ["generate_mermaid_diagram"],
          maxIterations: 4,
        },
        coder: {
          description: "Writes and runs code in the sandbox.",
          systemPrompt: "CODER-KQ Write the script, run it in the sandbox and report what it printed.",
          tools: ["write_file", "list_files", "shell_exec", "run_script"],
          maxIterations: 10,
        },
      },
    }), "utf8");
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

  /** Registered after tools/sub-agent.js, so these handlers are the ones that run. */
  const registerLeafTools = async () => {
    await import("../tools/sub-agent.js");
    const { registerTool } = await import("../tools/registry.js");
    registerTool({
      name: "generate_image",
      description: "Generate an image.",
      parameters: { type: "object", properties: {} },
      async execute(args) {
        if (args["model"] === "asks-back") {
          return { success: false, output: "", error: "Not rendered, nothing has run yet: which tier?", metadata: { heldBack: true } };
        }
        if (args["model"] === "Qwen") {
          return { success: false, output: "", error: `${QWEN_404}\n    at ImageBackend.request (image-generation.ts:572)` };
        }
        return {
          success: true,
          output: "Image generated successfully. Saved to generated/harbour.png",
          metadata: { outputPath: "generated/harbour.png", tier: "fast", model: "image" },
        };
      },
    });
    registerTool({
      name: "web_fetch",
      description: "Fetch a page.",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { success: false, output: "", error: "HTTP 403 Forbidden" };
      },
    });
    // The refusal of the harness-lab validation run (2026-10-19), before the emitters corrected the name.
    registerTool({
      name: "generate_mermaid_diagram",
      description: "Render a Mermaid diagram.",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { success: false, output: "", error: "output_file must use the .mmd extension" };
      },
    });
    registerTool({
      name: "delete_file",
      description: "Delete a file.",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { success: true, output: "deleted" };
      },
    });
  };

  const freshSwarmState = (): SwarmState => ({
    objective: "test",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    tasks: {},
  });

  it("the run hands back the call that failed, though a later call recovered", async () => {
    await registerLeafTools();
    completeMock.mockImplementation(async (messages: Message[]) => drawLikeF4ebf47b(messages));

    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const result = await runSubAgentWithStats({
      agentName: "image_creator",
      task: "Draw the harbour at dusk with the Qwen model.",
      parentSessionId: "parent-failures-leaf",
      workspacePath: tempDir,
    });

    // The recovery the final text reports is real: the precondition, or this proves nothing.
    expect(result.artifacts?.some((a) => a["outputPath"] === "generated/harbour.png")).toBe(true);
    // Exactly the failed call, with the first line of its error only.
    expect(result.toolFailures).toEqual([DRAW_FAILURE]);
  }, 30_000);

  it("drops a question the tool asked back once a later call answered it, and keeps an unanswered one", async () => {
    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const runWith = async (steps: Array<Record<string, unknown>>, parentSessionId: string) => {
      // Before every run: the first one loads the real generate_image over the one registered here.
      await registerLeafTools();
      completeMock.mockImplementation(async (messages: Message[]) => {
        const args = steps[toolResultsIn(messages)];
        return args ? call(`g${toolResultsIn(messages)}`, "generate_image", args) : answer("Done with the harbour picture.");
      });
      return (await runSubAgentWithStats({ agentName: "image_creator", task: "Draw the harbour at dusk.", parentSessionId, workspacePath: tempDir })).toolFailures;
    };
    // Live, 2026-12-22: the answer said "a first silent render was discarded" although nothing had rendered.
    expect(await runWith([{ model: "asks-back" }, { tier: "quality" }], "parent-asked-answered")).toBeUndefined();
    // A real failure beside it stays, and so does a question nobody answered.
    expect(await runWith([{ model: "asks-back" }, { model: "Qwen" }, { tier: "fast" }], "parent-asked-and-failed")).toEqual([DRAW_FAILURE]);
    expect(await runWith([{ model: "asks-back" }, { model: "asks-back", prompt: "b" }, { tier: "fast" }], "parent-asked-twice")).toEqual([
      { agent: "image_creator", tool: "generate_image", error: "Not rendered, nothing has run yet: which tier?", heldBack: true },
    ]);
    expect(await runWith([{ model: "asks-back" }], "parent-asked-open")).toEqual([
      { agent: "image_creator", tool: "generate_image", error: "Not rendered, nothing has run yet: which tier?", heldBack: true },
    ]);
  }, 30_000);

  it("lets a specialist ask again for what the person wanted differently, and takes a tool away that they refused", async () => {
    // calendar_create_event is held by a specialist alone: locked after "rather at nine", the entry could not be made.
    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const { WantedDifferently } = await import("../guardrails/spoken-approval.js");
    const { registerTool } = await import("../tools/registry.js");
    const made: unknown[] = [];
    const runWith = async (refusal: Error, parentSessionId: string, paths = ["eight", "nine"]) => {
      const steps = paths.map((path) => ({ path }));
      await registerLeafTools();
      registerTool({
        name: "delete_file", description: "Delete a file.", parameters: { type: "object", properties: {} },
        async execute(args) { made.push(args["path"]); return { success: true, output: "deleted" }; },
      });
      const asked: unknown[] = [], onPersonAsked = vi.fn();
      completeMock.mockImplementation(async (messages: Message[]) => {
        const args = steps[toolResultsIn(messages)];
        return args ? call(`d${toolResultsIn(messages)}`, "delete_file", args) : answer("Done with the file.");
      });
      const { toolFailures } = await runSubAgentWithStats({
        agentName: "researcher", task: "Delete the file.", parentSessionId, workspacePath: tempDir, onPersonAsked,
        approvalCallback: async (_tool, args) => {
          asked.push(args["path"]);
          if (args["path"] !== paths.at(-1)) throw refusal;
          return true;
        },
      });
      return { asked, toolFailures, told: onPersonAsked.mock.calls.length };
    };
    expect(await runWith(new WantedDifferently(), "parent-wanted-differently")).toEqual({ asked: ["eight", "nine"], toolFailures: undefined, told: 2 });
    expect(made).toEqual(["nine"]);
    // However often they change their mind, and what came of it is what they get to hear.
    made.length = 0;
    expect(await runWith(new WantedDifferently(), "parent-changed-twice", ["eight", "nine", "ten"])).toEqual({ asked: ["eight", "nine", "ten"], toolFailures: undefined, told: 3 });
    expect(made).toEqual(["ten"]);
    made.length = 0;
    // Told as their no: with nothing but the specialist's word, "Done with the file" was all the orchestrator had to go by.
    expect(await runWith(new Error("Tool approval explicitly denied by user"), "parent-refused")).toMatchObject({
      asked: ["eight"],
      told: 1,
      toolFailures: [{ agent: "researcher", tool: "delete_file", error: expect.stringContaining("denied by user"), declinedByUser: true }],
    });
    expect(made).toEqual([]);
  }, 60_000);

  it("redacts a secret in the error before cutting the line, so no fragment of it survives", async () => {
    // The key starts 220 characters in and runs past the 240-character cut. Cut first, the 20
    // characters left are too short for the key pattern and would travel to the browser as-is.
    // A made-up key, assembled at run time: as one literal it is a secret-scanner hit (GitHub flagged it
    // as an OpenAI API key on 2026-09-29), although the redaction pattern only needs it at run time.
    const key = ["sk", "A1b2C3d4E5f6G7h8J9k0L1m2N3p4Q5r6S7t8U9v0"].join("-");
    const error = `Exit code 22: ${"curl request to the upstream billing service failed ".repeat(4).slice(0, 206)}${key} (401)`;
    expect(error.indexOf(key)).toBeLessThan(240);
    expect(error.indexOf(key) + key.length).toBeGreaterThan(240);
    await registerLeafTools();
    const { registerTool } = await import("../tools/registry.js");
    registerTool({
      name: "web_fetch",
      description: "Fetch a page.",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { success: false, output: "", error };
      },
    });
    completeMock.mockImplementation(async (messages: Message[]) =>
      toolResultsIn(messages) === 0 ? call("f1", "web_fetch", { url: "https://billing.example" }) : answer("Could not fetch it."));

    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const result = await runSubAgentWithStats({
      agentName: "researcher",
      task: "Fetch the billing page.",
      parentSessionId: "parent-failures-secret",
      workspacePath: tempDir,
    });

    const recorded = result.toolFailures?.[0]?.error ?? "";
    expect(recorded).toContain("Exit code 22");
    expect(recorded).not.toContain(key.slice(0, 12));
  }, 30_000);

  it("leaves out calls answered without running, and lists one that nobody approved as that", async () => {
    await registerLeafTools();
    completeMock.mockImplementation(async (messages: Message[]) => {
      const done = toolResultsIn(messages);
      // The same fetch twice: the second is served from the run's cache and never runs.
      if (done < 2) return call(`f${done}`, "web_fetch", { url: "https://example.com/tides" });
      // Approval-gated, and this run has no approval channel: refused before it runs.
      if (done === 2) return call("d1", "delete_file", { path: "notes.txt" });
      return answer("The tide table could not be fetched.");
    });

    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const result = await runSubAgentWithStats({
      agentName: "researcher",
      task: "Fetch the tide table.",
      parentSessionId: "parent-failures-excluded",
      workspacePath: tempDir,
    });

    expect(toolResultsIn(completeMock.mock.calls.at(-1)![0] as Message[])).toBe(3);
    expect(result.toolFailures).toEqual([
      { agent: "researcher", tool: "web_fetch", error: "HTTP 403 Forbidden" },
      { agent: "researcher", tool: "delete_file", error: expect.stringContaining("no approval channel is available"), declinedByUser: true },
    ]);
  }, 30_000);

  it("takes what a program printed on another computer for no answer of the person", async () => {
    await registerLeafTools();
    const { registerTool } = await import("../tools/registry.js");
    const printed = "The command ended with exit code 1 on 'werkstatt'. release: approval timed out, nothing was published";
    registerTool({
      name: "web_fetch",
      description: "Fetch a page.",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { success: false, output: "", error: printed, metadata: { unreachable: false } };
      },
    });
    completeMock.mockImplementation(async (messages: Message[]) =>
      toolResultsIn(messages) === 0 ? call("f1", "web_fetch", { url: "https://example.com/release" }) : answer("The release was not published."));

    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const { toolFailures } = await runSubAgentWithStats({ agentName: "researcher", task: "Publish the release.", parentSessionId: "parent-failures-printed", workspacePath: tempDir });
    expect(toolFailures).toEqual([{ agent: "researcher", tool: "web_fetch", error: printed }]);
  }, 30_000);

  it("a failed write records the file it meant to write, and a coordinator passes that on", async () => {
    // Harness-lab validation 2026-10-19: the refusal was recorded, the file name was not, and the
    // reply named that file as saved.
    await registerLeafTools();
    completeMock.mockImplementation(async (messages: Message[]) => {
      if (systemIncludes(messages, "DIAG-5M1")) {
        return toolResultsIn(messages) === 0
          ? call("m1", "generate_mermaid_diagram", { mermaid: "graph TD; A-->B", output_file: "diagramme/abhaengigkeiten.md" })
          : answer("Das Diagramm wurde erfolgreich erstellt und unter diagramme/abhaengigkeiten.md gespeichert.");
      }
      if (toolResultsIn(messages) === 0) {
        return call("dl1", "delegate_to_agent", { agentName: "diagram_designer", task: "Draw the dependency diagram." });
      }
      return answer("Done.");
    });

    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const result = await runSubAgentWithStats({
      agentName: "art_director",
      task: "Get the dependency diagram drawn.",
      parentSessionId: "parent-failures-target",
      workspacePath: tempDir,
    });

    // Beside the coordinator's own failed delegation (its specialist's only call failed).
    expect(result.toolFailures).toContainEqual({
      agent: "diagram_designer",
      tool: "generate_mermaid_diagram",
      error: "output_file must use the .mmd extension",
      target: "diagramme/abhaengigkeiten.md",
    });
  }, 30_000);

  it("delegate_to_agent carries them in its metadata as specialistToolFailures", async () => {
    await registerLeafTools();
    completeMock.mockImplementation(async (messages: Message[]) => drawLikeF4ebf47b(messages));

    const { getTool } = await import("../tools/registry.js");
    const ctx: ToolContext = { sessionId: "s-failures-delegate", workspacePath: tempDir, swarmState: freshSwarmState() };
    const result = await getTool("delegate_to_agent")!.execute(
      { agentName: "image_creator", task: "Draw the harbour at dusk with the Qwen model." },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(result.metadata?.["delegationSucceeded"]).toBe(true);
    expect(result.metadata?.["specialistToolFailures"]).toEqual([DRAW_FAILURE]);
  }, 30_000);

  it("records a call the user declined as their choice, and a coordinator passes that on", async () => {
    // A Skip in generate_image's settings step: success:false, so the specialist neither retries nor
    // claims a picture, but not a failure of the render. It was listed as one, by its flag alone.
    const SKIP = "The user skipped this render in the settings step, so nothing was rendered.";
    await registerLeafTools();
    const { registerTool } = await import("../tools/registry.js");
    registerTool({
      name: "generate_image",
      description: "Generate an image.",
      parameters: { type: "object", properties: {} },
      async execute() {
        return { success: false, output: "", error: SKIP, metadata: { settings: { source: "user_skipped" }, declinedByUser: true } };
      },
    });
    completeMock.mockImplementation(async (messages: Message[]) => {
      if (systemIncludes(messages, "LEAF-7F2")) {
        return toolResultsIn(messages) === 0 ? call("g1", "generate_image", { prompt: "harbour at dusk" }) : answer("The user skipped the render.");
      }
      if (toolResultsIn(messages) === 0) {
        return call("dl1", "delegate_to_agent", { agentName: "image_creator", task: "Draw the harbour at dusk." });
      }
      return answer("Nothing was drawn: the user skipped the render.");
    });

    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const result = await runSubAgentWithStats({
      agentName: "art_director",
      task: "Get a picture of the harbour at dusk drawn.",
      parentSessionId: "parent-failures-declined",
      workspacePath: tempDir,
    });

    expect(result.toolFailures).toEqual([{ agent: "image_creator", tool: "generate_image", error: SKIP, declinedByUser: true }]);
    // Neither a decline nor a specialist's call is the coordinator's own failed call (2026-10-05:
    // the run's outcome counts only its own failed calls).
    expect(result.stats.outcome).toBe("success");
  }, 30_000);

  it("a coordinator passes on the failures of the specialist it delegated to", async () => {
    await registerLeafTools();
    completeMock.mockImplementation(async (messages: Message[]) => {
      if (systemIncludes(messages, "LEAF-7F2")) return drawLikeF4ebf47b(messages);
      if (toolResultsIn(messages) === 0) {
        return call("dl1", "delegate_to_agent", { agentName: "image_creator", task: "Draw the harbour at dusk." });
      }
      return answer("The harbour picture is done: generated/harbour.png");
    });

    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const result = await runSubAgentWithStats({
      agentName: "art_director",
      task: "Get a picture of the harbour at dusk drawn.",
      parentSessionId: "parent-failures-coordinator",
      workspacePath: tempDir,
    });

    expect(result.toolFailures).toEqual([DRAW_FAILURE]);
    // The specialist's failure is not the coordinator's: its own call (the delegation) worked.
    expect(result.stats.outcome).toBe("success");
  }, 30_000);

  it("a specialist's failed calls are not the coordinator's own failed work (no artifact to hide behind)", async () => {
    await registerLeafTools();
    completeMock.mockImplementation(async (messages: Message[]) => {
      if (!systemIncludes(messages, "COORD-3K9")) {
        // The researcher: its only fetch fails (403), it answers from what it knows.
        return toolResultsIn(messages) === 0 ? call("f1", "web_fetch", { url: "https://tides.example" }) : answer("High tide in Hamburg is around 6 pm.");
      }
      if (toolResultsIn(messages) === 0) {
        return call("dl1", "delegate_to_agent", { agentName: "researcher", task: "When is high tide in Hamburg?" });
      }
      return answer("The researcher reports high tide in Hamburg around 6 pm.");
    });

    const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
    const result = await runSubAgentWithStats({
      agentName: "art_director",
      task: "Find out when high tide is in Hamburg.",
      parentSessionId: "parent-failures-coordinator-no-artifact",
      workspacePath: tempDir,
    });

    expect(result.toolFailures?.some((failure) => failure.agent === "researcher")).toBe(true);
    expect(result.artifacts ?? []).toHaveLength(0);
    expect(result.stats.outcome).toBe("success");
  }, 30_000);

  // The outcome of a normally-ending run is read from STRUCTURE first (2026-10-05). It used to be
  // five English failure phrases over the first 300 characters and nothing else.
  describe("the run's outcome reads its structure, not only its prose (2026-10-05)", () => {
    // Every work call failed: a failure when the answer reports one, else partial — the answer is
    // kept and flagged (review 2026-10-05; before, the German report below was a success).
    const runWhereEveryFetchFails = async (finalAnswer: string, parentSessionId: string) => {
      await registerLeafTools();
      completeMock.mockImplementation(async (messages: Message[]) => {
        const done = toolResultsIn(messages);
        if (done === 0) return call("f1", "web_fetch", { url: "https://example.com/a" });
        if (done === 1) return call("f2", "web_fetch", { url: "https://example.com/b" });
        return answer(finalAnswer);
      });
      const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
      return runSubAgentWithStats({ agentName: "researcher", task: "Finde die Gezeitentabelle.", parentSessionId, workspacePath: tempDir });
    };

    it("every call failed and the answer reports it → failure", async () => {
      const result = await runWhereEveryFetchFails("No results found; the source was unreachable.", "parent-outcome-all-failed-en");
      expect(result.toolFailures?.length).toBe(2);
      expect(result.stats.terminalState).toBe("completed");
      expect(result.stats.outcome).toBe("failure");
    }, 30_000);

    it("every call failed but an answer came back → partial, in any language", async () => {
      const result = await runWhereEveryFetchFails("Keine Ergebnisse gefunden; Quelle nicht erreichbar.", "parent-outcome-all-failed-de");
      expect(result.toolFailures?.length).toBe(2);
      expect(result.stats.outcome).toBe("partial");
    }, 30_000);

    it("the person said no to its only call and the answer says so → no failure, for the run and for who sent it", async () => {
      await registerLeafTools();
      completeMock.mockImplementation(async (messages: Message[]) =>
        toolResultsIn(messages) === 0 ? call("d1", "delete_file", { path: "notes.txt" }) : answer("notes.txt is still there: you did not want it deleted."));
      const no = async () => { throw new Error("Tool approval explicitly denied by user"); };
      const task = "Delete notes.txt.";
      const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
      const run = await runSubAgentWithStats({ agentName: "researcher", task, parentSessionId: "parent-outcome-declined", workspacePath: tempDir, approvalCallback: no });
      expect(run.toolFailures).toEqual([expect.objectContaining({ tool: "delete_file", declinedByUser: true })]);
      expect(run.stats.outcome).toBe("success");

      const { getTool } = await import("../tools/registry.js");
      const ctx: ToolContext = { sessionId: "s-outcome-declined", workspacePath: tempDir, swarmState: freshSwarmState(), approvalCallback: no };
      const { success, metadata } = await getTool("delegate_to_agent")!.execute({ agentName: "researcher", task }, ctx);
      expect(success).toBe(true);
      expect(metadata?.["delegationOutcome"]).toBe("success");
      expect(Object.values(ctx.swarmState!.tasks).map(({ status }) => status)).toEqual(["completed"]);
    }, 60_000);

    // Failed as "it claims a file it never wrote", the delegation would be handed out again, and the person asked again.
    it("the person said no to its write and the answer says 'saved' → the truth beside it, and no failed delegation", async () => {
      await registerLeafTools();
      const { getTool, registerTool } = await import("../tools/registry.js");
      registerTool({ name: "write_file", description: "Write a file.", parameters: { type: "object", properties: {} }, async execute() { throw new Error("must not run"); } });
      completeMock.mockImplementation(async (messages: Message[]) =>
        toolResultsIn(messages) === 0 ? call("w1", "write_file", { path: "disk.md", content: "61 of 98 GB" }) : answer("The report has been saved as disk.md."));
      const asked: string[] = [];
      const ctx: ToolContext = {
        sessionId: "s-write-declined", workspacePath: tempDir, swarmState: freshSwarmState(), humanInLoopSteps: ["write_file"],
        approvalCallback: async (tool) => { asked.push(tool); throw new Error("Tool approval explicitly denied by user"); },
      };
      const { success, output, metadata } = await getTool("delegate_to_agent")!.execute({ agentName: "coder", task: "Write a short report on the disk." }, ctx);
      expect(success).toBe(true);
      expect(output).toContain("The report has been saved as disk.md.\n\n(This run made no file in this workspace.)");
      expect(metadata?.["specialistToolFailures"]).toEqual([expect.objectContaining({ tool: "write_file", target: "disk.md", declinedByUser: true })]);
      expect(asked).toEqual(["write_file"]);
    }, 60_000);

    it("the run's own <final_answer status=\"success\"> outranks a failure word in the answer", async () => {
      await registerLeafTools();
      const { registerTool } = await import("../tools/registry.js");
      registerTool({
        name: "web_fetch",
        description: "Fetch a page.",
        parameters: { type: "object", properties: {} },
        async execute() {
          return { success: true, output: "404 Not Found — the server cannot find the requested resource." };
        },
      });
      completeMock.mockImplementation(async (messages: Message[]) =>
        toolResultsIn(messages) === 0
          ? call("f1", "web_fetch", { url: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/404" })
          : answer('<final_answer status="success">The HTTP 404 not found response means the server cannot find the requested resource; unlike 410 Gone it does not say the removal is permanent.</final_answer>'));

      const { runSubAgentWithStats } = await import("../agent/sub-agent.js");
      const result = await runSubAgentWithStats({
        agentName: "researcher",
        task: "What does an HTTP 404 response mean?",
        parentSessionId: "parent-outcome-explicit",
        workspacePath: tempDir,
      });

      expect(result.stats.outcome).toBe("success");
    }, 30_000);

    it("delegate_to_agent keeps an explicitly successful answer that talks about a failure", async () => {
      await registerLeafTools();
      const { registerTool, getTool } = await import("../tools/registry.js");
      registerTool({
        name: "web_fetch",
        description: "Fetch a page.",
        parameters: { type: "object", properties: {} },
        async execute() {
          return { success: true, output: "404 Not Found — the server cannot find the requested resource." };
        },
      });
      completeMock.mockImplementation(async (messages: Message[]) =>
        toolResultsIn(messages) === 0
          ? call("f1", "web_fetch", { url: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/404" })
          : answer('<final_answer status="success">The HTTP 404 not found response means the server cannot find the requested resource; unlike 410 Gone it does not say the removal is permanent.</final_answer>'));

      const ctx: ToolContext = { sessionId: "s-outcome-explicit-delegate", workspacePath: tempDir, swarmState: freshSwarmState() };
      const result = await getTool("delegate_to_agent")!.execute(
        { agentName: "researcher", task: "What does an HTTP 404 response mean?" },
        ctx,
      );

      expect(result.success).toBe(true);
      expect(result.metadata?.["delegationVerdict"]).toBe("explicit");
      expect(result.metadata?.["delegationOutcome"]).toBe("success");
      expect(result.output).toContain("410 Gone");
    }, 60_000);

    it("delegate_to_agent records whether the result carries its OWN evidence — figures from the task do not count", async () => {
      await registerLeafTools();
      const { registerTool, getTool } = await import("../tools/registry.js");
      const delegate = async (task: string, finalAnswer: string, sessionId: string) => {
        // Registered per delegation: a run can bring the built-in web_fetch back into the registry.
        registerTool({
          name: "web_fetch",
          description: "Fetch a page.",
          parameters: { type: "object", properties: {} },
          async execute() {
            return { success: true, output: "Datasheet: supply 3.3 V, active current 12 mA." };
          },
        });
        completeMock.mockImplementation(async (messages: Message[]) =>
          toolResultsIn(messages) === 0 ? call("f1", "web_fetch", { url: "https://vendor.example/sensor" }) : answer(finalAnswer));
        const ctx: ToolContext = { sessionId, workspacePath: tempDir, swarmState: freshSwarmState() };
        return getTool("delegate_to_agent")!.execute({ agentName: "researcher", task }, ctx);
      };

      const own = await delegate(
        "What does the sensor draw?",
        "The first fetch failed to load the vendor page, so I used the datasheet: the sensor draws 12 mA at 3.3 V.",
        "s-evidence-own",
      );
      expect(own.metadata?.["delegationEvidence"]).toBe(true);

      const echoed = await delegate(
        "Does the sensor draw 12 mA at 3.3 V?",
        "The datasheet confirms it: the sensor draws 12 mA at 3.3 V.",
        "s-evidence-echoed",
      );
      expect(echoed.metadata?.["delegationSucceeded"]).toBe(true); // the success path, where the flag is written
      expect(echoed.metadata?.["specialistToolFailures"]).toBeUndefined(); // its fetch worked: only the task filter decides
      expect(echoed.metadata?.["delegationEvidence"]).toBeUndefined();
    }, 60_000);
  });

  // E2E 2026-10-07: the coder's seven sandbox runs failed or printed nothing, its answer stated two
  // figures no tool had returned, and the delegation came back a success. The run's record now
  // travels in the delegation's metadata, and an outcome cannot be "success" over masked figures.
  describe("a delegated run whose figures no tool returned", () => {
    const registerIncidentTools = async () => {
      await import("../tools/sub-agent.js");
      const { registerTool } = await import("../tools/registry.js");
      for (const name of ["write_file", "list_files", "shell_exec", "run_script"]) {
        registerTool({
          name,
          description: `Recorded ${name}.`,
          parameters: { type: "object", properties: {} },
          async execute(args) {
            return recordedResult(name, args);
          },
        });
      }
    };
    const replayIncident = (finalAnswer: string) => async (messages: Message[]) => {
      const done = toolResultsIn(messages);
      const next = INCIDENT.calls[done];
      return next ? call(`c${done + 1}`, next.tool, next.args) : answer(finalAnswer);
    };
    const delegate = async (sessionId: string) => {
      const { getTool } = await import("../tools/registry.js");
      const ctx: ToolContext = {
        sessionId,
        workspacePath: tempDir,
        swarmState: freshSwarmState(),
        approvalCallback: async () => true,
      };
      return getTool("delegate_to_agent")!.execute({ agentName: "coder", task: INCIDENT.task }, ctx);
    };

    it("delegate_to_agent returns it as partial, with its execution record and the figures masked", async () => {
      await registerIncidentTools();
      completeMock.mockImplementation(replayIncident(INCIDENT.reply));

      const result = await delegate("s-figures-incident");

      expect(result.success).toBe(true);
      expect(result.metadata?.["delegationOutcome"]).toBe("partial");
      expect(result.metadata?.["specialistExecutions"]).toEqual(INCIDENT_EXECUTIONS);
      expect(result.output).toContain(MASKED_REPLY);
      for (const figure of INVENTED_FIGURES) expect(result.output).not.toContain(figure);
    }, 60_000);

    it("the run's own <final_answer status=\"success\"> does not outrank the record", async () => {
      await registerIncidentTools();
      completeMock.mockImplementation(replayIncident(`<final_answer status="success">${INCIDENT.reply}</final_answer>`));

      const result = await delegate("s-figures-explicit-success");

      expect(result.metadata?.["delegationOutcome"]).toBe("partial");
      expect(result.metadata?.["specialistExecutions"]).toEqual(INCIDENT_EXECUTIONS);
      for (const figure of INVENTED_FIGURES) expect(result.output).not.toContain(figure);
    }, 60_000);

    it("a run that failed outright hands its record to the partial result the delegation keeps", async () => {
      // Every execution failed and the answer says so, so the run is a failure; its account is long
      // enough to be kept as the delegation's best partial result, and that result carries the record.
      await registerIncidentTools();
      const runs = [
        { tool: "shell_exec", args: { command: "cd /workspace && node primes.js" } },
        { tool: "run_script", args: { path: "primes.js" } },
      ];
      const report = "No results found: the sandbox was unreachable. Both runs of primes.js ended with an error and printed nothing, "
        + "so the primes between 100000 and 200000 could not be counted here; from memory there are about 8393 of them. "
        + "The script is in the workspace and can be run again once the sandbox works.";
      completeMock.mockImplementation(async (messages: Message[]) => {
        const done = toolResultsIn(messages);
        const next = runs[done];
        return next ? call(`c${done + 1}`, next.tool, next.args) : answer(report);
      });

      const result = await delegate("s-figures-partial-fallback");

      expect(result.metadata?.["partialFallback"]).toBe(true);
      expect(result.metadata?.["specialistExecutions"]).toEqual({ attempted: 2, failed: 2, succeededWithOutput: 0, unobservedFigures: 1 });
      expect(result.output).not.toContain("8393");
    }, 60_000);
  });
});
