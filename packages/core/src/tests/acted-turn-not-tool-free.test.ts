import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A TURN THAT ACTED IS NOT A TOOL-FREE TURN.
 *
 * Session 2c2b9e2c (2026-12-21, invented data): the person agreed to a weekly reminder, and a plan
 * step made it with schedule_task. The turn counted only delegations and workflows as work, so it
 * still read as tool-free: the next call was forced to call a tool, the confirmation was judged
 * ungrounded, and the auto research handed "Ja, passt so, leg sie bitte an." to mission_coordinator,
 * which made the reminder a second time as a scene and a cron job. A step that changes something
 * outside (guardrails/consent-check.ts toolActsOutside) now marks the turn as one that acted, called
 * by the model or run as a plan step, and the guards on a tool-free answer stand down.
 */

const streamMock = vi.hoisted(() => vi.fn());
const completeMock = vi.hoisted(() => vi.fn(async () => ({
  content: "synthesized",
  tool_calls: [],
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  finishReason: "stop",
})));
/** The routing tier. Its "VERDICT: yes" is the up-front judge calling the request source-sensitive. */
const routingCompleteMock = vi.hoisted(() => vi.fn(async () => ({
  content: "VERDICT: yes",
  tool_calls: [],
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  finishReason: "stop",
})));
const auditMock = vi.hoisted(() => vi.fn());

vi.mock("../providers/index.js", () => {
  const provider = {
    checkHealth: async () => ({ healthy: true }),
    verifyToolCallSupport: async () => true,
    complete: (...args: unknown[]) => completeMock(...(args as [])),
    stream: (...args: unknown[]) => streamMock(...(args as [])),
    embed: async () => [],
    isHealthy: () => true,
  };
  const routingProvider = { ...provider, complete: (...args: unknown[]) => routingCompleteMock(...(args as [])) };
  return {
    applyActiveModelPreset: (model: unknown) => model,
    getChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: (tier: string) => (tier === "routing" ? routingProvider : null),
    createChatProvider: () => provider,
    tierModelDefaults: () => ({}),
  };
});
vi.mock("../guardrails/rate-limiter.js", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("../guardrails/input.js", () => ({
  checkInput: vi.fn(() => ({ allowed: true, detectedPatterns: [] })),
  checkToolOutput: vi.fn(() => ({ allowed: true })),
}));
vi.mock("../guardrails/moderation.js", () => ({
  moderateInputText: vi.fn(async () => null),
  moderateToolResultText: vi.fn(async () => null),
}));
vi.mock("../guardrails/output.js", () => ({ scanOutput: vi.fn((text: string) => ({ safe: true, redacted: text })) }));
vi.mock("../audit/logger.js", () => ({ logAudit: auditMock }));

/** The tools the turn calls, stubbed: `executed` holds every call, in order. */
const executed = vi.hoisted(() => [] as string[]);
/** The step a stubbed plan ran, as record_plan reports it in nestedCalls. */
const planStep = vi.hoisted(() => ({ tool: "schedule_task", success: true }));
vi.mock("../tools/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/registry.js")>();
  return {
    ...actual,
    executeTool: vi.fn(async (name: string) => {
      executed.push(name);
      if (name === "schedule_task") {
        return {
          success: true,
          output: "Scheduled **sched_mxt01** — \"Bestellliste Moosgrund prüfen\"\nRuns on `0 8 * * 5` (Europe/Berlin), next at 2026-12-25 08:00.",
          metadata: { scheduleId: "sched_mxt01", label: "Bestellliste Moosgrund prüfen", cron: "0 8 * * 5" },
        };
      }
      if (name === "schedule_list") {
        return { success: true, output: "No scheduled tasks.", metadata: { count: 0 } };
      }
      if (name === "record_plan") {
        // A folded plan round (orchestration.planRoundFold): the plan ran inside the call and reports
        // its step as execute_plan does.
        return {
          success: true,
          output: `Plan recorded and run. s1 [done] ${planStep.tool}: Scheduled sched_mxt01, every Friday at 08:00.`,
          metadata: {
            planExecution: true,
            steps: 1,
            executed: ["s1"],
            delegated: 0,
            failed: planStep.success ? 0 : 1,
            nestedCalls: [{ tool: "execute_plan", success: true }, { tool: planStep.tool, success: planStep.success }],
          },
        };
      }
      return { success: true, output: `${name} done`, metadata: {} };
    }),
  };
});

/** The model's confirmation: dense in times, dates and ids, as the structural ungrounded tier counts them. */
const CONFIRMATION = [
  "Erledigt — die wöchentliche Erinnerung „Bestellliste Moosgrund prüfen“ ist angelegt (Kennung sched_mxt01).",
  "Sie läuft jeden Freitag um 08:00 Uhr (Cron 0 8 * * 5, Europe/Berlin), zum ersten Mal am 25.12.2026 um 08:00 Uhr,",
  "danach am 01.01.2027, am 08.01.2027 und am 15.01.2027, ohne Endtermin, also 52 Läufe im Jahr 2027.",
  "Jeder Lauf postet den Hinweis in diese Unterhaltung; entfernen lässt sie sich jederzeit mit der Kennung sched_mxt01.",
].join(" ");

const tempDirs: string[] = [];

async function loadRuntime(orchestration: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "sai-acted-turn-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "starlingai.json"), JSON.stringify({
    workspacePath: dir,
    agents: { mainAssistant: { toolMode: "orchestration_only" } },
    orchestration: {
      planFirst: false,
      discoveryPrefetch: false,
      qaDeliveryLoop: false,
      riskGatedQA: false,
      finalResponseQaGate: false,
      ...orchestration,
    },
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = join(dir, "starlingai.json");
  vi.resetModules();
  const [{ AgentSession, resetSessionsForTests }, { runTurn }] = await Promise.all([
    import("../agent/session.js"),
    import("../agent/runtime.js"),
    // Registered in this module graph's registry, as the gateway's built-in registration does, so
    // the turn offers them; executeTool is stubbed above, so neither runs.
    import("../tools/schedule.js"),
    import("../tools/turn-plan-tool.js"),
  ]);
  resetSessionsForTests();
  return { AgentSession, runTurn, workspacePath: dir };
}

function toolCallStream(callId: string, toolName: string, args: Record<string, unknown>) {
  return (async function* () {
    yield { type: "tool_call_start", toolCallId: callId, toolName };
    yield { type: "tool_call_delta", toolCallId: callId, argumentsDelta: JSON.stringify(args) };
    yield { type: "done", finishReason: "tool_calls", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  })();
}

function textStream(text: string) {
  return (async function* () {
    yield { type: "text_delta", content: text };
    yield { type: "done", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  })();
}

/** The model calls `toolName` on its first call and confirms on every call after. */
function callThenConfirm(toolName: string, args: Record<string, unknown>) {
  let call = 0;
  streamMock.mockImplementation(() => {
    call += 1;
    return call === 1 ? toolCallStream("c1", toolName, args) : textStream(CONFIRMATION);
  });
}

const SCHEDULE_ARGS = { kind: "repeat", cron: "0 8 * * 5", label: "Bestellliste Moosgrund prüfen", task: "Erinnere an die Bestellliste vom Kräuterkontor Moosgrund." };
const PLAN_ARGS = { objective: "Wöchentliche Erinnerung anlegen", steps: [{ kind: "direct", tool: "schedule_task", toolArgs: SCHEDULE_ARGS }] };
const REQUEST = "Ja, passt so, leg sie bitte an.";

const streamOptions = () => streamMock.mock.calls.map((args) => args[3] as Record<string, unknown> | undefined);
const auditTypes = () => auditMock.mock.calls.map((call) => {
  const [event, data] = call as [string, Record<string, unknown> | undefined];
  return typeof data?.["type"] === "string" ? `${event}:${data["type"] as string}` : event;
});

afterEach(async () => {
  delete process.env["SAI_CONFIG_PATH"];
  streamMock.mockReset();
  completeMock.mockClear();
  routingCompleteMock.mockReset().mockResolvedValue({ content: "VERDICT: yes", tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" });
  auditMock.mockClear();
  executed.length = 0;
  planStep.tool = "schedule_task";
  planStep.success = true;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
  (await import("../config/loader.js")).resetConfigForTests();
});

describe("toolActsOutside — the steps that change something outside, by name", () => {
  it("counts a step a person approves per call, a scheduled run, a webhook and a browser step that can send", async () => {
    const { toolActsOutside } = await import("../guardrails/consent-check.js");
    for (const name of ["schedule_task", "schedule_remove", "mail_send_draft", "send_email", "swarm_save_job", "shell_exec", "webhook__deploy", "browser_click", "browser_press_key", "mcp__pdf__pdf_sign"]) {
      expect(toolActsOutside(name), name).toBe(true);
    }
  });

  it("does not count a read, the plan or a delegation", async () => {
    const { toolActsOutside } = await import("../guardrails/consent-check.js");
    for (const name of ["schedule_list", "read_file", "list_files", "web_search", "record_plan", "execute_plan", "delegate_to_agent", "ask_user", "browser_navigate", "browser_snapshot"]) {
      expect(toolActsOutside(name), name).toBe(false);
    }
  });
});

describe("after a step that acted, the ungrounded-answer guard stands down", () => {
  // The structural tier only: no up-front judge, no semantic judge. What it counts is in the draft.
  const GUARDS = { ungroundedFactualAnswerGuard: true, semanticUngroundedFactualGuard: false, upfrontSourceSensitiveClassifier: false, autoResearchOnRefusal: true };

  it("the fixture is one the structural tier rejects", async () => {
    const { looksLikeUnsourcedSpecificClaims } = await import("../agent/citation-honesty.js");
    expect(looksLikeUnsourcedSpecificClaims(CONFIRMATION)).toBe(true);
  });

  it.each([
    ["called by the model", "schedule_task", SCHEDULE_ARGS],
    ["run as a plan step", "record_plan", PLAN_ARGS],
  ])("a schedule_task %s: the confirmation ships, with no research retry and nothing delegated", async (_how, tool, args) => {
    const { AgentSession, runTurn, workspacePath } = await loadRuntime(GUARDS);
    callThenConfirm(tool, args);

    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
    const output = await runTurn({ session, userMessage: REQUEST });

    const types = auditTypes();
    expect(types).not.toContain("guardrail_flagged:tool_free_research_answer_rejected");
    expect(types).not.toContain("guardrail_flagged:source_sensitive_auto_research_delegated");
    expect(executed).toEqual([tool]);
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(output.response).toContain("sched_mxt01");
  }, 60_000);

  it.each([
    ["a read the model called", () => callThenConfirm("schedule_list", {})],
    ["a plan whose step only read", () => { planStep.tool = "schedule_list"; callThenConfirm("record_plan", PLAN_ARGS); }],
    ["a plan whose acting step failed", () => { planStep.success = false; callThenConfirm("record_plan", PLAN_ARGS); }],
  ])("the control, %s: the same confirmation is still rejected as ungrounded", async (_how, arrange) => {
    const { AgentSession, runTurn, workspacePath } = await loadRuntime(GUARDS);
    arrange();

    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
    await runTurn({ session, userMessage: REQUEST });

    expect(auditTypes()).toContain("guardrail_flagged:tool_free_research_answer_rejected");
  }, 60_000);
});

describe("after a step that acted, the semantic ungrounded-claim judge is not asked", () => {
  // The semantic tier only. The routing tier answers "VERDICT: yes": asked, it calls the draft ungrounded.
  const SEMANTIC = { ungroundedFactualAnswerGuard: false, semanticUngroundedFactualGuard: true, upfrontSourceSensitiveClassifier: false, autoResearchOnRefusal: false };

  it.each([
    ["a schedule_task the model called", "schedule_task", SCHEDULE_ARGS, false],
    ["the control, a read the model called", "schedule_list", {}, true],
  ])("%s", async (_how, tool, args, judged) => {
    const { UNGROUNDED_JUDGE_MIN_CHARS } = await import("../agent/ungrounded-claim-judge.js");
    expect(CONFIRMATION.length).toBeGreaterThanOrEqual(UNGROUNDED_JUDGE_MIN_CHARS);
    const { AgentSession, runTurn, workspacePath } = await loadRuntime(SEMANTIC);
    callThenConfirm(tool, args);

    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
    await runTurn({ session, userMessage: REQUEST });

    expect(auditTypes().includes("guardrail_flagged:semantic_ungrounded_factual_detected")).toBe(judged);
  }, 60_000);
});

describe("after a step that acted, an answer like the last one is not a re-pasted old answer", () => {
  // The turn before showed the draft; this one made it and confirms in nearly the same words, as the
  // person's "Ja, passt so" turn did. The ungrounded tiers are off: only the regurgitation check reads it.
  const QUIET = { ungroundedFactualAnswerGuard: false, semanticUngroundedFactualGuard: false, upfrontSourceSensitiveClassifier: false, autoResearchOnRefusal: false };

  it.each([
    ["a schedule_task the model called", "schedule_task", SCHEDULE_ARGS, REQUEST, "no", false],
    ["the control, a read the model called", "schedule_list", {}, REQUEST, "no", true],
    ["nor is the text the person asked for again", "schedule_list", {}, "Zeig mir das bitte noch einmal.", "yes", false],
    ["where a file was to be built nobody is asked", "schedule_list", {}, "Erstelle bitte die Datei dazu.", "yes", true],
    ["without a verdict the copy is not sent", "schedule_list", {}, "Zeig mir das bitte noch einmal.", "", true],
  ])("%s", async (_how, tool, args, request, again, flagged) => {
    const { AgentSession, runTurn, workspacePath } = await loadRuntime(QUIET);
    routingCompleteMock.mockResolvedValue({ content: `VERDICT: ${again}`, tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" });
    callThenConfirm(tool, args);

    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
    session.addMessage({ role: "user", content: "Plane eine wöchentliche Erinnerung für freitags um 8 Uhr. Zeig sie mir vorher." });
    session.addMessage({ role: "assistant", content: CONFIRMATION });
    await runTurn({ session, userMessage: request });

    expect(auditTypes().includes("guardrail_flagged:tool_free_regurgitated_prior_answer")).toBe(flagged);
  }, 60_000);
});

describe("after a step that acted, the turn is no longer forced to call a tool", () => {
  // The up-front judge calls the request source-sensitive, so the turn must orchestrate before it
  // answers and its calls are forced until it has.
  const FORCED = { upfrontSourceSensitiveClassifier: true, forceToolChoiceWhenOrchestrationRequired: true, autoResearchOnRefusal: false };

  it("a plan step that made the reminder releases the next call", async () => {
    const { AgentSession, runTurn, workspacePath } = await loadRuntime(FORCED);
    callThenConfirm("record_plan", PLAN_ARGS);

    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
    await runTurn({ session, userMessage: REQUEST });

    expect(streamOptions()[0]?.["toolChoice"], "the first call was not forced").toBe("required");
    expect(streamOptions()[1]?.["toolChoice"], "the call after the reminder was made was still forced").toBeUndefined();
  }, 60_000);

  it("the control: a plan step that only read leaves the next call forced", async () => {
    const { AgentSession, runTurn, workspacePath } = await loadRuntime(FORCED);
    planStep.tool = "schedule_list";
    callThenConfirm("record_plan", PLAN_ARGS);

    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
    await runTurn({ session, userMessage: REQUEST });

    expect(streamOptions()[0]?.["toolChoice"]).toBe("required");
    expect(streamOptions()[1]?.["toolChoice"], "a read released the forced orchestration").toBe("required");
  }, 60_000);
});
