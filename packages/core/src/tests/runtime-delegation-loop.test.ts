import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const streamMock = vi.hoisted(() => vi.fn());
const completeMock = vi.hoisted(() => vi.fn(async () => ({
  content: "synthesized",
  tool_calls: [],
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  finishReason: "stop",
})));

vi.mock("../providers/index.js", () => {
  const provider = {
    checkHealth: async () => ({ healthy: true }),
    verifyToolCallSupport: async () => true,
    complete: (...args: Parameters<typeof completeMock>) => completeMock(...args),
    stream: (...args: Parameters<typeof streamMock>) => streamMock(...args),
    embed: async () => [],
    isHealthy: () => true,
  };

  return {
    // Identity: no model preset is active in tests, so the turn's context window
    // stays the one the config declares.
    applyActiveModelPreset: (model: unknown) => model,
    getChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: () => null,
    // With no tier configured, the tier-shaped calls (the oversight judge, forceSynthesis)
    // build their own instance from the caller's merged config instead of borrowing the
    // thinking-on orchestrator — so the factory has to answer here too. Same stub: what these
    // tests pin is the runtime's control flow, not which instance the call landed on
    // (runtime-tier-fallback-controls.test.ts pins that).
    createChatProvider: () => provider,
    tierModelDefaults: (tier: string) => (tier === "routing" ? { enableThinking: false, reasoningEffort: "none" } : {}),
  };
});

vi.mock("../guardrails/rate-limiter.js", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("../guardrails/input.js", () => ({
  checkInput: vi.fn(() => ({ allowed: true, detectedPatterns: [] })),
  checkToolOutput: vi.fn(() => ({ allowed: true })),
}));

vi.mock("../guardrails/moderation.js", () => ({
  moderateInputText: vi.fn(async () => null),
  moderateToolResultText: vi.fn(async () => null),
}));

vi.mock("../guardrails/output.js", () => ({
  scanOutput: vi.fn((text: string) => ({ safe: true, redacted: text })),
}));

vi.mock("../audit/logger.js", () => ({
  logAudit: vi.fn(),
}));

import { AgentSession, resetSessionsForTests } from "../agent/session.js";
import { logAudit } from "../audit/logger.js";
import { buildModelVisibleToolResult, deriveDelegationTaskFromArgs, runTurn } from "../agent/runtime.js";
import { getConfig, resetConfigForTests } from "../config/loader.js";
import { registerTool, unregisterTool, type ToolContext } from "../tools/registry.js";
import { turnSteeringManager } from "../agent/turn-steering.js";
import { STILL_TO_BE_MADE_SYSTEM } from "../agent/work-elsewhere.js";
import { currentChatRequestId } from "../runtime/request-context.js";
import { writeSharedFact } from "../swarm/memory.js";

interface DelegationLoopFixtures {
  identicalLoop: {
    agentName: string;
    task: string;
    delegatedOutput: string;
  };
  delegateLimit: {
    agentName: string;
    tasks: string[];
    delegatedOutputs: string[];
  };
}

const fixtures = JSON.parse(
  readFileSync(new URL("./fixtures/runtime-delegation-loop.json", import.meta.url), "utf8"),
) as DelegationLoopFixtures;
const tempConfigDirs: string[] = [];
// Each test's own workspace: a turn reads the workspace's memory, skills, flow memory and files.
let workspacePath = "";

async function loadFreshRuntimeForToolMode(
  toolMode: "hybrid" | "orchestration_only",
  extraConfig: Record<string, unknown> = {},
) {
  const tempDir = mkdtempSync(join(tmpdir(), "starlingai-runtime-toolmode-"));
  tempConfigDirs.push(tempDir);
  const configPath = join(tempDir, "starlingai.json");
  writeFileSync(configPath, JSON.stringify({
    workspacePath,
    agents: {
      mainAssistant: {
        toolMode,
      },
    },
    ...extraConfig,
  }), "utf8");
  process.env["SAI_CONFIG_PATH"] = configPath;
  vi.resetModules();

  const [{ AgentSession: FreshAgentSession, resetSessionsForTests: freshResetSessionsForTests }, { runTurn: freshRunTurn }, registryModule] = await Promise.all([
    import("../agent/session.js"),
    import("../agent/runtime.js"),
    import("../tools/registry.js"),
  ]);

  return {
    AgentSession: FreshAgentSession,
    resetSessionsForTests: freshResetSessionsForTests,
    runTurn: freshRunTurn,
    registerTool: registryModule.registerTool,
    unregisterTool: registryModule.unregisterTool,
  };
}

function createDelegateToolCallStream(callId: string, args: Record<string, unknown>) {
  return (async function* () {
    yield { type: "tool_call_start", toolCallId: callId, toolName: "delegate_to_agent" };
    yield { type: "tool_call_delta", toolCallId: callId, argumentsDelta: JSON.stringify(args) };
    yield {
      type: "done",
      finishReason: "tool_calls",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  })();
}

function createToolCallStream(callId: string, toolName: string, args: Record<string, unknown>) {
  return (async function* () {
    yield { type: "tool_call_start", toolCallId: callId, toolName };
    yield { type: "tool_call_delta", toolCallId: callId, argumentsDelta: JSON.stringify(args) };
    yield {
      type: "done",
      finishReason: "tool_calls",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  })();
}

function createTextThenToolCallStream(text: string, callId: string, toolName: string, args: Record<string, unknown>) {
  return (async function* () {
    yield { type: "text_delta", content: text };
    yield { type: "tool_call_start", toolCallId: callId, toolName };
    yield { type: "tool_call_delta", toolCallId: callId, argumentsDelta: JSON.stringify(args) };
    yield {
      type: "done",
      finishReason: "tool_calls",
      usage: { promptTokens: 1, completionTokens: 4096, totalTokens: 4097 },
    };
  })();
}

function createMultiToolCallStream(calls: Array<{ id: string; toolName: string; args: Record<string, unknown> }>) {
  return (async function* () {
    for (const call of calls) {
      yield { type: "tool_call_start", toolCallId: call.id, toolName: call.toolName };
      yield { type: "tool_call_delta", toolCallId: call.id, argumentsDelta: JSON.stringify(call.args) };
    }
    yield {
      type: "done",
      finishReason: "tool_calls",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  })();
}

function createTextStream(text: string) {
  return (async function* () {
    yield { type: "text_delta", content: text };
    yield {
      type: "done",
      finishReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  })();
}

function createThrowingStream(message: string) {
  return (async function* () {
    throw new Error(message);
  })();
}

function createLengthLimitedTextStream(text: string) {
  return (async function* () {
    yield { type: "text_delta", content: text };
    yield {
      type: "done",
      finishReason: "length",
      usage: { promptTokens: 1, completionTokens: 4096, totalTokens: 4097 },
    };
  })();
}

beforeEach(() => {
  workspacePath = mkdtempSync(join(tmpdir(), "starlingai-runtime-loop-"));
  tempConfigDirs.push(workspacePath);
});

afterEach(() => {
  for (const dir of tempConfigDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  delete process.env["SAI_CONFIG_PATH"];
  resetConfigForTests();
  unregisterTool("delegate_to_agent");
  unregisterTool("create_ephemeral_agent");
  unregisterTool("search_agents");
  unregisterTool("search_workflows");
  unregisterTool("run_workflow");
  streamMock.mockReset();
  completeMock.mockClear();
  vi.mocked(logAudit).mockClear();
  resetSessionsForTests();
});

describe("runtime delegated-loop regressions", () => {
  it("recovers delegated evidence and never returns empty when the parent LLM stream errors after tool work", async () => {
    // De-lexicalized regression for the llm_error_evidence_backstop path: a GENERAL
    // error-handling + never-empty invariant (not source-sensitive). A neutral English
    // task delegates, the specialist returns partial evidence, then the parent LLM stream
    // throws. The catch-block backstop (runtime.ts) must recover that evidence into a
    // NON-blocked final answer rather than surfacing a bare LLM error. Replaces a deleted
    // test whose only failure was a source-sensitive scenario (now a dead gate).
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("delegate_before_error", {
          agentName: "mission_coordinator",
          task: "Draft the portable ESP32 recorder deliverable.",
        });
      }
      return createThrowingStream("context window overflow after delegation");
    });

    const recoveredArtifactEvidence = [
      "Delegated result from mission_coordinator — PARTIAL PROGRESS (TIMEOUT).",
      "Observed evidence:",
      "Recovered evidence snippets from completed tools:",
      "- Saved artifact workspace/esp32-recorder-project/README.md (486 chars) via write_file."
        + " Preview: # ESP32 5-microphone array recorder — a flat, battery-powered capture device for OTA transcription.",
    ].join("\n");

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: recoveredArtifactEvidence,
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        delegationOutcome: "partial",
        terminalState: "timeout",
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Draft the portable ESP32 recorder deliverable.",
    });

    expect(result.blocked).toBe(false);
    expect(result.performance?.finishReason).toBe("llm_error_evidence_backstop");
    expect(result.response).toContain("workspace/esp32-recorder-project/README.md");
    expect(result.response).toContain("5-microphone array");
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(streamMock).toHaveBeenCalledTimes(2);

    const transcript = session.toTranscript();
    expect(transcript.at(-1)?.role).toBe("assistant");
    expect(transcript.at(-1)?.content).toContain("workspace/esp32-recorder-project/README.md");
  });

  describe("a browser run's page results after a model error (E2E 2026-10-12)", () => {
    // The browser agent summed the catalogue and shared the total as a finding; then the model server
    // dropped, its run ended with its last page results, and the orchestrator's next call failed too.
    // The backstop shipped the page results as the reply, over the total the run had shared.
    const pageResults = [1, 2, 3].map((page) =>
      `### Ran Playwright code \`\`\`js await page.getByRole('link', { name: 'Seite ${page}' }).click(); \`\`\` `
      + `### Page - Page URL: http://shop.example.test/produkte/seite-${page}.html - Page Title: Produkte – Seite ${page} `
      + "### Snapshot yaml - generic [active] [ref=e1]: - banner [ref=e2]: - strong [ref=e3]: Example GmbH "
      + "- navigation [ref=e4]: - link \"Start\" [ref=e5] [cursor=pointer]: - /url: /index.html");

    async function runBrowserTurnThatLosesTheModel(sharesTheTotal: boolean) {
      let llmCallCount = 0;
      streamMock.mockImplementation(() => {
        llmCallCount += 1;
        if (llmCallCount === 1) {
          return createDelegateToolCallStream("delegate_browser", {
            agentName: "browser_agent",
            task: "Sum the prices of all catalogue items under 50 EUR.",
          });
        }
        return createThrowingStream("Connection error.");
      });
      const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
      registerTool({
        name: "delegate_to_agent",
        description: "Delegate to a specialist.",
        parameters: { type: "object", properties: {} },
        execute: vi.fn(async () => {
          if (sharesTheTotal) {
            await writeSharedFact(session.id, "articles_under_50_total", "227,40 € — 8 Artikel kosten weniger als 50 €");
          }
          return {
            success: true,
            output: [
              "Delegated result from browser_agent — PARTIAL PROGRESS.",
              "Observed evidence:",
              "Recovered evidence snippets from completed tools:",
              ...pageResults.map((result) => `- ${result}`),
            ].join("\n"),
            metadata: { agentName: "browser_agent", delegationSucceeded: true, delegationOutcome: "partial", terminalState: "completed" },
          };
        }),
      });
      return runTurn({ session, userMessage: "What do all catalogue items under 50 EUR cost together?" });
    }

    it("ships the finding the run shared", async () => {
      const result = await runBrowserTurnThatLosesTheModel(true);

      expect(result.performance?.finishReason).toBe("llm_error_evidence_backstop");
      expect(result.response).toContain("227,40");
      expect(result.response).not.toContain("Ran Playwright code");
      expect(result.response).not.toContain("[ref=e");
    });

    it("reports the model error rather than ship the page results, when the run shared nothing", async () => {
      const result = await runBrowserTurnThatLosesTheModel(false);

      expect(result.performance?.finishReason).toBe("llm_error");
      expect(result.response).not.toContain("Ran Playwright code");
      expect(result.response).not.toContain("[ref=e");
    });
  });

  it("treats a Stop that cuts the model call short as a cancel, not as an error to back-stop", async () => {
    // Session 807684e9: Stop landed 1.2 s after the delegation returned, aborted the orchestrator's
    // next call, and the catch relayed the specialist's evidence as the turn's answer. Same shape as
    // the backstop case above, except that the call fails BECAUSE the caller aborted.
    const stop = new AbortController();
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("delegate_before_stop", {
          agentName: "mission_coordinator",
          task: "Draft the portable ESP32 recorder deliverable.",
        });
      }
      return (async function* () {
        stop.abort();
        throw new DOMException("This operation was aborted", "AbortError");
      })();
    });
    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => ({
        success: true,
        output: [
          "Delegated result from mission_coordinator — PARTIAL PROGRESS (TIMEOUT).",
          "Observed evidence:",
          "Recovered evidence snippets from completed tools:",
          "- Saved artifact workspace/esp32-recorder-project/README.md (486 chars) via write_file."
            + " Preview: # ESP32 5-microphone array recorder — a flat, battery-powered capture device for OTA transcription.",
        ].join("\n"),
        metadata: { agentName: "mission_coordinator", delegationSucceeded: true, delegationOutcome: "partial", terminalState: "timeout" },
      })),
    });
    const session = new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });

    const result = await runTurn({ session, userMessage: "Draft the portable ESP32 recorder deliverable.", signal: stop.signal });

    expect(result.blocked).toBe(true);
    expect(result.performance?.finishReason).toBe("aborted");
    expect(result.response).not.toContain("README.md");
    // Nothing was saved as the turn's answer.
    expect(session.toTranscript().some((entry) => entry.role === "assistant" && entry.content.includes("README.md"))).toBe(false);
    expect(vi.mocked(logAudit).mock.calls.some(([, data]) => (data as { type?: string }).type === "llm_error_evidence_backstop")).toBe(false);
  });

  it("forces a real fetch when the user gives a URL and the model answers tool-free (urlFetchEnforcement)", async () => {
    // Restores (structurally) the honesty enforcement the de-lex stripped: a URL in the user's
    // message + a tool-free draft about its content → reject + force a fetch (live session 29796f86
    // fabricated a job posting from a link it never fetched). Trigger is the STRUCTURAL URL regex
    // (userMessageCarriesActionableUrl) + no-real-research gate — no topic/language keywords.
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      orchestration: { urlFetchEnforcement: true },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        // The model tries to ANSWER the page's content without fetching it (the fabrication).
        return createTextStream("## Projektübersicht\nRolle: AI Engineer\nAnforderungen: 3+ Jahre LLM, RAG, Fine-Tuning.\nIch habe die Ausschreibung geladen.");
      }
      if (llmCallCount === 2) {
        return createDelegateToolCallStream("url_fetch_delegate", {
          agentName: "researcher",
          task: "Fetch and read the linked page, then report its contents.",
        });
      }
      return createTextStream("Based on the fetched page, here is the grounded summary.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Fetched page: AI/Data Science Engineer role; requires 3+ years LLM/RAG, Python, Docker.",
      metadata: { agentName: "researcher", attemptedAgents: ["researcher"], delegationSucceeded: true, delegationOutcome: "success", terminalState: "completed" },
    }));
    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "hier ist das projekt https://www.freelancermap.de/projekt/ai-data-science-engineer-llm-rag",
    });

    expect(result.blocked).toBe(false);
    // The tool-free draft about the URL was REJECTED and a real fetch was forced.
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "delegation_required", details: "tool_free_research_answer_rejected" }),
    ]));
    expect(delegateExecuteMock).toHaveBeenCalled();                       // the URL was actually fetched
    expect(result.response).not.toContain("Ich habe die Ausschreibung geladen"); // the fabricated draft did not ship

    freshRuntime.unregisterTool("delegate_to_agent");
  });

  describe("the failed-research honesty block on a review of pasted code (E2E 2026-10-12)", () => {
    // The analyst grepped the workspace for the code the person had pasted, found nothing, and came
    // back partial; the orchestrator then answered from the pasted code, and the honesty block
    // replaced that answer with "Research did not complete", as its text began then.
    const PASTED_CODE = [
      "```python",
      "def invoice_total(line_items):",
      "    subtotal = sum(item[\"price\"] * item[\"qty\"] for item in line_items)",
      "    return int(subtotal * 1.2)",
      "",
      "def receipt_total(lines):",
      "    return int(sum(line[\"amount\"] for line in lines) * 1.2)",
      "```",
    ].join("\n");
    const ANALYSIS = "Der Fehler ist int(): Es schneidet die Nachkommastellen ab, statt zu runden. "
      + "Derselbe Fehler steckt in receipt_total in receipts.py.";

    async function runReviewTurn(userMessage: string) {
      const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
        orchestration: { failedResearchHonestyBackstop: true },
      });
      let llmCallCount = 0;
      streamMock.mockImplementation(() => {
        llmCallCount += 1;
        return llmCallCount === 1
          ? createDelegateToolCallStream("delegate_review", { agentName: "code_analyst", task: "Review the invoice code for the rounding bug." })
          : createTextStream(ANALYSIS);
      });
      freshRuntime.registerTool({
        name: "delegate_to_agent",
        description: "Delegate to a specialist.",
        parameters: { type: "object", properties: {} },
        execute: vi.fn(async () => ({
          success: true,
          output: "[code_analyst]: No matches for /int\\(/ in **/*.py.",
          metadata: { agentName: "code_analyst", delegationSucceeded: true, delegationOutcome: "partial", terminalState: "completed" },
        })),
      });
      const session = new freshRuntime.AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
      const result = await freshRuntime.runTurn({ session, userMessage });
      freshRuntime.unregisterTool("delegate_to_agent");
      return result;
    }

    it("ships the answer from the pasted code", async () => {
      const result = await runReviewTurn(
        `Statische Code-Analyse, bitte nichts ausführen: Die Summen von invoice_total fallen um bis zu einen Cent zu niedrig aus. Benenne den Fehler und jede weitere Stelle mit demselben Fehler.\n\n${PASTED_CODE}`,
      );

      expect(result.response).toContain("receipts.py");
      expect(result.response).not.toContain("nichts ergeben, was ich belegen kann");
    });

    it("control: still blocks the same answer to a question that pasted nothing", async () => {
      const result = await runReviewTurn(
        "Die Summen von invoice_total in unserem Repository fallen um bis zu einen Cent zu niedrig aus. Benenne den Fehler und jede weitere Stelle mit demselben Fehler.",
      );

      expect(result.response).toBe("Das hat nicht geklappt: Dieser Lauf hat nichts ergeben, was ich belegen kann. Soll ich es noch einmal versuchen?");
    });
  });

  it("does NOT force a fetch when urlFetchEnforcement is off (default) — structural flag gate", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {}); // flag defaults off
    streamMock.mockImplementation(() => createTextStream("A brief note that references https://example.com/x."));
    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });
    const result = await freshRuntime.runTurn({
      session,
      userMessage: "have a look at https://example.com/x",
    });
    expect(result.blocked).toBe(false);
    expect(result.guardrailEvents ?? []).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ details: "tool_free_research_answer_rejected" }),
    ]));
  });

  it("forces research when a no-URL factual draft is specifics-dense and tool-free (ungroundedFactualAnswerGuard)", async () => {
    // The GENERAL (no-URL) sibling of urlFetchEnforcement: a current-events/factual question answered
    // tool-free from training memory with a specifics-dense draft (audit fe496ec5 "news von heute" →
    // invented DAX/EZB bulletin, zero delegations). Trigger is the STRUCTURAL fact-shape token count
    // (looksLikeUnsourcedSpecificClaims), no topic/language keyword table.
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      orchestration: { ungroundedFactualAnswerGuard: true },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        // The model recites current state from memory (the fabrication) — dense with fact-shaped tokens.
        return createTextStream(
          "Aktuelle Nachrichten von heute, Stand 14:00 Uhr:\n"
          + "- Der DAX schloss bei 24.000 Punkten, ein Plus von 1,2 % gegenüber dem Vortag.\n"
          + "- Die EZB hält den Leitzins unverändert bei 3,75 % und signalisiert eine Pause.\n"
          + "- Die NASA plant den Artemis-Start für 2026, das Budget liegt bei 4,1 Mrd USD.\n"
          + "- Der Ölpreis der Sorte Brent liegt bei 82 USD pro Barrel, ein Rückgang von 0,8 %.\n"
          + "- Der Goldpreis erreichte 2.150 USD je Feinunze, ein neues Jahreshoch für 2026.\n"
          + "Diese Meldungen fassen die wichtigsten wirtschaftlichen Ereignisse des Tages zusammen und geben einen Überblick.",
        );
      }
      if (llmCallCount === 2) {
        return createDelegateToolCallStream("news_delegate", {
          agentName: "researcher",
          task: "Search for today's top news and report the sourced findings.",
        });
      }
      return createTextStream("Based on the searched results, here is the grounded, sourced news summary.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Searched news: real headlines with sources gathered by the researcher.",
      metadata: { agentName: "researcher", attemptedAgents: ["researcher"], delegationSucceeded: true, delegationOutcome: "success", terminalState: "completed" },
    }));
    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "was sind die neuesten nachrichten von heute?",
    });

    expect(result.blocked).toBe(false);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "delegation_required", details: "tool_free_research_answer_rejected" }),
    ]));
    expect(delegateExecuteMock).toHaveBeenCalled();                 // real research was forced
    expect(result.response).not.toContain("24.000");               // the fabricated bulletin did not ship

    freshRuntime.unregisterTool("delegate_to_agent");
  });

  it("does not reject a note written from the user's own notes and dated today (ungroundedFactualAnswerGuard)", async () => {
    // A SOAP note from the user's notes repeats their values ("Fieber bis 38,5" → "38,5 °C") and dates
    // itself from the prompt's date line. Counted as unsourced specifics, it was rejected and drafted
    // again: 23 s more for the same note. Supplied specifics no longer count.
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      orchestration: { ungroundedFactualAnswerGuard: true },
    });
    const now = new Date();
    const today = `${String(now.getDate()).padStart(2, "0")}.${String(now.getMonth() + 1).padStart(2, "0")}.${now.getFullYear()}`;
    const note = `**SOAP-Notiz — ENTWURF** · Datum: ${today}\n\n`
      + "**S (Subjektiv)**\nHerr Mustermann, 68 J. Seit 3 Tagen Husten, Fieber bis 38,5 °C, Halsschmerzen.\n\n"
      + "**O (Objektiv)**\nLunge frei. Rachen gerötet. RR 135/85 mmHg, SpO2 97 %.\n\n"
      + "**A (Assessment)**\nVerdacht auf viralen Infekt der oberen Atemwege.\n\n"
      + `**P (Plan)**\nSymptomatische Therapie. AU für 3 Tage, vom ${today} bis [zu ergänzen]. `
      + `Wiedervorstellung bei Verschlechterung.\n\nENTWURF – ärztliche Freigabe erforderlich (Stand ${today}).`;
    const { looksLikeUnsourcedSpecificClaims } = await import("../agent/citation-honesty.js");
    // Date, year, "38,5 °C" and "97 %": counted without the notes.
    expect(looksLikeUnsourcedSpecificClaims(note)).toBe(true);

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      return createTextStream(note);
    });
    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Schreibe aus diesen Stichpunkten eine SOAP-Notiz:\n"
        + "Hr. Mustermann, 68 J., seit 3 Tagen Husten, Fieber bis 38,5, Halsschmerzen. Lunge frei, Rachen gerötet, RR 135/85, SpO2 97 %. "
        + "Vd. a. viralen Infekt der oberen Atemwege. Symptomatisch, Wiedervorstellung bei Verschlechterung, AU für 3 Tage.",
    });

    expect(result.guardrailEvents ?? []).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ details: "tool_free_research_answer_rejected" }),
    ]));
    expect(llmCallCount).toBe(1);
    expect(result.response).toContain("38,5 °C");
  });

  it("lets the orchestrator pick the specialist that holds ungrounded specifics, instead of pinning the researcher", async () => {
    // Session 56d4f3e4: "summarize the last two" (mails listed the turn before) was drafted from the
    // subject lines. The ungrounded-claim check rightly rejected it, then pinned researcher with the
    // bare follow-up as its task. The researcher has no mailbox; it read nothing and invented both
    // mails. The facts were the user's own, so the delegation the model chose must run as chosen.
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      orchestration: { ungroundedFactualAnswerGuard: true },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createTextStream(
          "Zusammenfassung der letzten beiden E-Mails:\n"
          + "- Mail 1 vom 02.10.2026, 08:32 Uhr: Die Karte wurde abgeschlossen, Aufwand 14 Stunden, Budget 3.200 EUR.\n"
          + "- Mail 2 vom 02.10.2026, 05:49 Uhr: Die Abrechnung umfasst 3 Positionen über 412,50 EUR, Frist 15.10.2026.\n"
          + "- Beide Mails nennen Termine am 20.10.2026 und 27.10.2026, jeweils um 09:00 Uhr.\n"
          + "- Die Gesamtsumme beträgt 3.612,50 EUR, das sind 12 % mehr als im Vormonat.\n"
          + "Damit sind beide Nachrichten vollständig zusammengefasst und es besteht kein weiterer Handlungsbedarf.",
        );
      }
      if (llmCallCount === 2) {
        return createDelegateToolCallStream("mail_delegate", {
          agentName: "mail_agent",
          task: "Read the two newest messages in full and summarize what each says.",
        });
      }
      return createTextStream("Both mails, as read by the mail agent: grounded summary.");
    });

    const delegateExecuteMock = vi.fn(async (_args: Record<string, unknown>) => ({
      success: true,
      output: "Read both messages: the full text of each.",
      metadata: { agentName: "mail_agent", attemptedAgents: ["mail_agent"], delegationSucceeded: true, delegationOutcome: "success", terminalState: "completed" },
    }));
    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "gib mir eine zusammenfassung der letzten beiden",
    });

    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "delegation_required", details: "tool_free_research_answer_rejected" }),
    ]));
    expect(result.guardrailEvents).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ details: "required_research_original_task_enforced" }),
    ]));
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(delegateExecuteMock.mock.calls[0]![0]).toMatchObject({ agentName: "mail_agent" });
    // The correction names no agent: the second request carries no "agentName=\"researcher\"" order.
    const correction = JSON.stringify(streamMock.mock.calls[1]?.[0] ?? []);
    expect(correction).toContain("COMPLIANCE CORRECTION");
    expect(correction).not.toContain('agentName=\\"researcher\\"');

    freshRuntime.unregisterTool("delegate_to_agent");
  });

  it("does NOT force research when ungroundedFactualAnswerGuard is off (default)", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {}); // flag defaults off
    streamMock.mockImplementation(() => createTextStream(
      "Aktuelle Lage: DAX 24.000 (+1,2 %), EZB-Zins 3,75 %, Artemis-Start 2026, Öl 82 USD. "
      + "Diese Angaben fassen die wichtigsten Kennzahlen des Tages zusammen und geben einen kompakten Überblick über den Markt.",
    ));
    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });
    const result = await freshRuntime.runTurn({
      session,
      userMessage: "was sind die neuesten nachrichten von heute?",
    });
    expect(result.blocked).toBe(false);
    expect(result.guardrailEvents ?? []).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ details: "tool_free_research_answer_rejected" }),
    ]));
  });

  it("does NOT force research when a specifics-dense answer was grounded via search_documents this turn", async () => {
    // Run repro (session d9ed5ea2 t4): a document-grounded CV answer — retrieved via an EXPLICIT
    // search_documents call, not auto-RAG (documentRagFoundDocs stays false) — was force-delegated to a
    // 0-iteration researcher. The specifics are SOURCED from the attached doc, so the guard must exclude
    // the turn. Structural: keyed on the per-turn search_documents tool-call count, no keyword table.
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      orchestration: { ungroundedFactualAnswerGuard: true },
    });
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("doc_1", "search_documents", { query: "candidate roles and experience" });
      }
      // Specifics-dense answer sourced from the retrieved document (fact-shape tokens: years, %, €).
      return createTextStream(
        "Aus dem beigefügten Lebenslauf: 2018–2024 als Senior Engineer tätig, davor 3 Jahre als Consultant. "
        + "Führte 12 Projekte, steigerte den Durchsatz um 40 %, verwaltete ein Budget von 250.000 EUR. "
        + "Diese Angaben stammen direkt aus dem Dokument und fassen die Kernpunkte des Profils zusammen.",
      );
    });
    const searchDocsMock = vi.fn(async () => ({
      success: true,
      output: "CV: Senior Engineer 2018–2024, 12 projects, +40% throughput, €250k budget.",
      metadata: {},
    }));
    freshRuntime.registerTool({
      name: "search_documents",
      description: "Search attached documents (RAG).",
      parameters: { type: "object", properties: {} },
      execute: searchDocsMock,
    });
    const delegateExecuteMock = vi.fn(async () => ({
      success: true, output: "researcher output", metadata: { agentName: "researcher", delegationSucceeded: true },
    }));
    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new freshRuntime.AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
    const result = await freshRuntime.runTurn({ session, userMessage: "Fasse den Werdegang aus meinem Lebenslauf zusammen." });

    expect(result.blocked).toBe(false);
    expect(result.guardrailEvents ?? []).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ details: "tool_free_research_answer_rejected" }),
    ]));
    expect(delegateExecuteMock).not.toHaveBeenCalled();  // NOT force-delegated to a researcher
    expect(result.response).toContain("40 %");            // the grounded answer shipped unchanged

    freshRuntime.unregisterTool("search_documents");
    freshRuntime.unregisterTool("delegate_to_agent");
  });

  it("does NOT force research when a specifics-dense answer was grounded via recall_context this turn", async () => {
    // The userOwnFacts sibling: profile facts retrieved via recall_context are legitimate grounding, so a
    // specifics-dense "about me" answer must not be force-researched (private profile isn't on the web).
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      orchestration: { ungroundedFactualAnswerGuard: true },
    });
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("rc_1", "recall_context", { query: "user profile and background" });
      }
      return createTextStream(
        "Laut deinem Profil: seit 2015 als Lead Developer tätig, betreust 8 Repositories, "
        + "reduziertest die Build-Zeit um 35 %, dein Team umfasst 6 Personen. "
        + "Diese Informationen stammen aus deinem hinterlegten Profil und fassen deinen Hintergrund zusammen.",
      );
    });
    const recallMock = vi.fn(async () => ({
      success: true,
      output: "Profile: Lead Developer since 2015, 8 repos, -35% build time, team of 6.",
      metadata: {},
    }));
    freshRuntime.registerTool({
      name: "recall_context",
      description: "Recall stored profile/memory/skill context.",
      parameters: { type: "object", properties: {} },
      execute: recallMock,
    });
    const delegateExecuteMock = vi.fn(async () => ({
      success: true, output: "researcher output", metadata: { agentName: "researcher", delegationSucceeded: true },
    }));
    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new freshRuntime.AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
    const result = await freshRuntime.runTurn({ session, userMessage: "Was weißt du über meinen beruflichen Hintergrund?" });

    expect(result.blocked).toBe(false);
    expect(result.guardrailEvents ?? []).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ details: "tool_free_research_answer_rejected" }),
    ]));
    expect(delegateExecuteMock).not.toHaveBeenCalled();
    expect(result.response).toContain("35 %");

    freshRuntime.unregisterTool("recall_context");
    freshRuntime.unregisterTool("delegate_to_agent");
  });

  it("forces synthesis after delegated clarification evidence instead of re-delegating", async () => {
    const { agentName, task, delegatedOutput } = fixtures.identicalLoop;

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      return createDelegateToolCallStream(`call_${llmCallCount}`, {
        agentName,
        task,
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: delegatedOutput,
      metadata: {
        agentName,
        attemptedAgents: [agentName],
        routingReason: { confidence: "high" },
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });
    const observedToolResults: string[] = [];

    const result = await runTurn({
      session,
      userMessage: "Start the authorized pentest.",
      onToolResult: (_toolCallId, _name, toolResult) => observedToolResults.push(toolResult),
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("synthesized");
    expect(result.performance?.finishReason).toBe("synthesis_required_tool_call_rejected");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(observedToolResults).toHaveLength(1);
    expect(observedToolResults[0]).toContain("## Authorization Confirmed");
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "synthesis_required", details: "post_orchestration_tool_call_rejected" }),
    ]));
    expect(logAudit).toHaveBeenCalledWith(
      "turn_scorecard",
      expect.objectContaining({
        forcedSynthesisFired: true,
        finishReason: "synthesis_required_tool_call_rejected",
      }),
      expect.objectContaining({ severity: "info" }),
    );

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.content).toContain(`Delegated result from ${agentName}`);
    expect(toolMessages[0]?.content).not.toContain("## Authorization Confirmed");
  });

  it("synthesizes instead of spending the full delegate limit after grounded delegated clarification", async () => {
    const { agentName, tasks, delegatedOutputs } = fixtures.delegateLimit;
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      return createDelegateToolCallStream(`limit_${llmCallCount}`, {
        agentName,
        task: tasks[llmCallCount - 1] ?? tasks[tasks.length - 1],
      });
    });
    let delegatedOutputIndex = 0;

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: delegatedOutputs[delegatedOutputIndex++] ?? delegatedOutputs[delegatedOutputs.length - 1] ?? "",
      metadata: {
        agentName,
        attemptedAgents: [agentName],
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Continue the pentest.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("synthesized");
    expect(result.performance?.finishReason).toBe("user_response_required_tool_call_rejected");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "synthesis_required", details: "post_orchestration_tool_call_rejected" }),
    ]));
    expect(logAudit).toHaveBeenCalledWith(
      "turn_scorecard",
      expect.objectContaining({
        forcedSynthesisFired: true,
        finishReason: "user_response_required_tool_call_rejected",
      }),
      expect.objectContaining({ severity: "info" }),
    );

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.content).toContain("Delegated result from pentest_coordinator");
    expect(toolMessages[0]?.content).toContain("Please confirm the authorization reference from the request.");
  });

  it("resynthesizes narrated tool-trace final responses into a direct answer", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("call_trace", {
          agentName: "researcher",
          task: "Research current penetration testing frameworks.",
        });
      }

      return createTextStream([
        "I'll search for more specific information on penetration testing frameworks and methodologies.",
        "",
        "[Tool: web_search(maxResults: 10, query: \"OWASP testing guide\") → Web Search Results for: ...]",
        "",
        "Now let me create a comprehensive document with all this information.",
      ].join("\n\n"));
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "OWASP WSTG, PTES, and NIST SP 800-115 are the relevant frameworks.",
      metadata: {
        agentName: "researcher",
        attemptedAgents: ["researcher"],
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Research current penetration testing frameworks.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("synthesized");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(session.getHistory().at(-1)?.content).toBe("synthesized");
  });

  it("emits a scorecard when the max-iteration terminal synthesis path returns", async () => {
    const fresh = await loadFreshRuntimeForToolMode("hybrid");
    streamMock.mockImplementation(() => createToolCallStream("web_1", "web_search", { query: "portable recorder mcu" }));

    const webSearchExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Observed evidence:\nESP32-P4 and STM32U5 are relevant MCU options.",
    }));

    fresh.registerTool({
      name: "web_search",
      description: "Search the web.",
      parameters: { type: "object", properties: {} },
      execute: webSearchExecuteMock,
    });

    const session = new fresh.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await fresh.runTurn({
      session,
      // Avoid a leading "research" command (now classified source-sensitive) —
      // this test exercises the max-iteration synthesis mechanic, not routing.
      userMessage: "Summarize portable recorder MCU options.",
      maxIterationsOverride: 1,
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("synthesized");
    expect(result.performance?.finishReason).toBe("max_tool_iterations");
    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(webSearchExecuteMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(logAudit).toHaveBeenCalledWith(
      "turn_scorecard",
      expect.objectContaining({
        version: 2,
        forcedSynthesisFired: false,
        finishReason: "max_tool_iterations",
        finalAnswerLength: "synthesized".length,
        toolIterations: 1,
        criteriaStatus: "not_run",
        artifactProbeStatus: "not_requested",
      }),
      expect.objectContaining({ severity: "info" }),
    );
    expect(vi.mocked(logAudit).mock.calls.filter((call) => call[0] === "turn_scorecard")).toHaveLength(1);
  });

  // Adversarial review 2026-10-05: the sanitizer no longer empties narration, so a max-iteration
  // synthesis that is only step narration survived as the answer of an already overrun turn. The
  // forced-terminal path now chooses its fallback for narration the way it did for empty text.
  it("does not ship a narration-only max-iteration synthesis as the answer", async () => {
    const fresh = await loadFreshRuntimeForToolMode("hybrid");
    streamMock.mockImplementation(() => createToolCallStream("web_1", "web_search", { query: "portable recorder mcu" }));
    completeMock.mockResolvedValueOnce({
      content: "Let me compile the final report now.",
      tool_calls: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: "stop",
    });
    fresh.registerTool({
      name: "web_search",
      description: "Search the web.",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => ({
        success: true,
        output: "Observed evidence:\nESP32-P4 and STM32U5 are relevant MCU options.",
      })),
    });
    const session = new fresh.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await fresh.runTurn({
      session,
      userMessage: "Summarize portable recorder MCU options.",
      maxIterationsOverride: 1,
    });

    expect(result.performance?.finishReason).toBe("max_tool_iterations");
    expect(result.response).not.toContain("Let me compile the final report now.");
    expect(result.response.trim().length).toBeGreaterThan(0);
    // …and the overrun turn does not pay for ANOTHER forced synthesis to replace the narration.
    expect(completeMock).toHaveBeenCalledTimes(1);
  });

  it("resynthesizes empty post-tool final responses into a direct answer", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("call_empty", {
          agentName: "researcher",
          task: "Research current penetration testing frameworks.",
        });
      }

      return createTextStream("");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "OWASP WSTG, PTES, and NIST SP 800-115 are the relevant frameworks.",
      metadata: {
        agentName: "researcher",
        attemptedAgents: ["researcher"],
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Research current penetration testing frameworks.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("synthesized");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(session.getHistory().at(-1)?.content).toBe("synthesized");
  });

  it("falls back to delegated evidence when both the final draft and forced synthesis are empty", async () => {
    // Exercise the recovery machinery, not the single-deliverable relay (cost-center 2).
    getConfig().orchestration.relaySingleDeliverable = false;
    const delegatedEvidence = [
      "## Recherche-Ergebnis: Robuste Edge-Service-Integration",
      "",
      "### Kein fertiger One-Click-Adapter",
      "Es gibt keinen fertigen Adapter, der gleichzeitig Offline-Pufferung, klare Sync-Zustaende und zentralisierte Gateway-Konfiguration abdeckt.",
      "",
      "### Beste Integrationskandidaten",
      "| Baustein | Rolle | Vorteil | Hinweis |",
      "|----------|------|---------|---------|",
      "| Gateway-Config | Endpoint-Quelle | Zentral | Kein Duplikat in Clients |",
      "| Local Queue | Offline-Puffer | Robust | Bounded retries noetig |",
      "| Sync Worker | Uebertragung | Explizit | Status sichtbar halten |",
      "",
      "### Queue-zu-Sync-Option",
      "- Bounded Sync Queue: 4 Prioritaetsklassen, Retry-Budget, Low-Power-Modus.",
      "- Empfehlung: lokaler Puffer mit Record-/Sync-Button statt dauerhaftem Polling.",
      "",
      "### Fazit",
      "1. Zentralisierte Gateway-Konfiguration ist die robusteste Basis fuer das Deployment.",
      "2. Eine lokale Queue ist die realistischste Option bei intermittierender Verbindung.",
      "3. Fuer dein Projekt ist ein expliziter Sync-Modus mit getrenntem Record- und Sync-Status die klarste Bauform.",
    ].join("\n");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("call_empty_backstop", {
          agentName: "researcher",
          task: "Find robust edge-service integration patterns for an offline-capable recorder.",
        });
      }

      return createTextStream("");
    });

    completeMock.mockImplementationOnce(async () => ({
      content: "",
      tool_calls: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: "stop",
    }));

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: delegatedEvidence,
      metadata: {
        agentName: "researcher",
        attemptedAgents: ["researcher"],
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Find robust edge-service integration patterns for an offline-capable recorder.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("## Recherche-Ergebnis: Robuste Edge-Service-Integration");
    expect(result.response).toContain("Gateway-Config");
    expect(result.response).not.toContain("I wasn't able to generate a usable reply for that turn");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(session.getHistory().at(-1)?.content).toContain("Bounded Sync Queue");
  });

  it("falls back to rich delegated evidence when resynthesis is still too short", async () => {
    const detailedEvidence = [
      "1. Centralized endpoint configuration remains the strongest current fit when the deployment needs one authoritative runtime source and minimal client-side drift.",
      "2. A bounded local queue remains attractive when long offline windows matter more than immediate server-side processing.",
      "3. An explicit sync worker adds useful control but still depends on careful retry budgets, observability, and clear status transitions for a polished field deployment.",
      "4. Push-based delivery is best when connectivity is reliable, but offline-first capture still favors local buffering unless a companion transport is acceptable.",
      "5. Off-the-shelf workflow modules remain useful for prototypes; exact product constraints still usually require a small custom integration layer.",
      "6. A practical 2026 stack still pairs centralized configuration with a bounded local queue when reliability matters more than turnkey module reuse.",
      "7. Verification should happen before drafting the final recommendation: inspect the active endpoint source, inspect retry limits, inspect sync state transitions, and only then summarize what is actually supported by evidence.",
      "8. Shared findings should be read before launching another research wave so the coordinator can reuse endpoint, queue, and sync-worker facts that are already known instead of delegating the same lookup again.",
      "9. The final response should be grounded in shared findings and delegated evidence: include confirmed endpoint ownership, offline behavior, retry policy, and unknowns rather than relying on model memory about generic edge deployments.",
    ].join("\n\n");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("coverage_delegate_1", {
          agentName: "web_task_coordinator",
          task: "Research the best 2026 runtime options for offline-capable service integration.",
        });
      }

      return createTextStream([
        "1. Centralized config is useful.",
        "2. Local queues help.",
      ].join("\n"));
    });

    completeMock.mockResolvedValueOnce({
      content: "Short synthesis.",
      tool_calls: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: "stop",
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: detailedEvidence,
      metadata: {
        agentName: "web_task_coordinator",
        attemptedAgents: ["web_task_coordinator"],
        routingReason: { confidence: "high" },
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Which runtime options are best in 2026 for offline-capable service integration?",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe(detailedEvidence);
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
  });

  it("uses grounded delegate evidence and asks the user whether to raise the limit when the per-turn delegation limit is hit", async () => {
    const detailedEvidence = [
      "1. ESP32-P4 remains the strongest current fit when the recorder needs local UI control, stronger DSP headroom, and a practical Wi-Fi-first developer path on one compact battery-powered board.",
      "2. STM32U5 remains the conservative low-power option when unattended runtime and sleep-heavy duty cycles matter more than aggressive on-device audio or inference work.",
      "3. RP2350 is capable but still shifts too much burden onto custom board bring-up and external audio-front-end integration for a polished OTA recorder build.",
      "4. nRF5340 is better when BLE audio transport is the main goal, but it is less compelling than ESP32-class parts for a self-contained Wi-Fi recorder.",
      "5. Flat multi-mic recorder arrays still mostly require custom PCB work if the target is a credit-card form factor with exact geometry and battery constraints.",
      "6. The practical direction is still an ESP32-class Wi-Fi MCU plus a custom microphone array PCB rather than waiting for a turnkey off-the-shelf recorder board.",
      "Next step: inspect the battery-runtime trade-off notes before deciding whether to keep delegating or stop here.",
    ].join("\n\n");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      return createDelegateToolCallStream(`limit_stop_${llmCallCount}`, {
        agentName: "web_task_coordinator",
        task: `Research portable recorder MCU options pass ${llmCallCount}`,
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: detailedEvidence,
      metadata: {
        agentName: "web_task_coordinator",
        attemptedAgents: ["web_task_coordinator"],
        routingReason: { confidence: "high" },
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Keep researching the best portable recorder MCU stack.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("best grounded result collected so far");
    expect(result.response).toContain("ESP32-P4 remains the strongest current fit");
    expect(result.response).toContain("tell me to raise the delegation limit for this task");
    expect(result.response).toContain("Otherwise, we can stop here.");
    expect(streamMock).toHaveBeenCalledTimes(6);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(5);
    expect(completeMock).toHaveBeenCalledTimes(0);
  });

  it("rewrites next-turn handoff responses into a direct synthesized answer", async () => {
    // Exercise the recovery machinery, not the single-deliverable relay (cost-center 2).
    getConfig().orchestration.relaySingleDeliverable = false;
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("call_handoff", {
          agentName: "researcher",
          task: "Research how StarlingAI can improve itself.",
        });
      }

      return createTextStream([
        "Based on the evidence collected from the delegation attempt, here is the status of your request:",
        "",
        "No further tool calls can be made in this turn.",
        "Would you like me to initiate a new delegation attempt for this research task in the next turn?",
      ].join("\n"));
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Sub-agent produced no final response.",
      metadata: {
        agentName: "researcher",
        attemptedAgents: ["researcher"],
        delegationSucceeded: false,
        delegationOutcome: "failure",
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      // Avoid a leading "research" command (now classified source-sensitive) —
      // this test exercises the next-turn-handoff rewrite, not routing.
      userMessage: "Summarize how StarlingAI can improve itself.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("synthesized");
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(session.getHistory().at(-1)?.content).toBe("synthesized");
  });

  it("does not stream provisional final text live after tool-backed turns", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("call_no_live_post_tool_text", {
          agentName: "researcher",
          task: "Research current penetration testing frameworks.",
        });
      }

      return createTextStream("This provisional streamed text should not be emitted live.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "OWASP WSTG, PTES, and NIST SP 800-115 are the relevant frameworks.",
      metadata: {
        agentName: "researcher",
        attemptedAgents: ["researcher"],
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const chunks: string[] = [];
    const result = await runTurn({
      session,
      userMessage: "Research current penetration testing frameworks.",
      onChunk: (text) => chunks.push(text),
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("This provisional streamed text should not be emitted live.");
    expect(chunks).toEqual([]);
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledTimes(0);
  });

  it("does not leak mixed text/tool-call drafts and stops unavailable write_file loops", async () => {
    streamMock
      .mockImplementationOnce(() => createTextThenToolCallStream(
        "This is a long provisional artifact draft that must not be streamed.",
        "write_file_1",
        "write_file",
        { path: "artifacts/guide.md", content: "# Guide\nDraft" },
      ))
      .mockImplementationOnce(() => createTextThenToolCallStream(
        "This is the repeated provisional artifact draft that must also stay hidden.",
        "write_file_2",
        "write_file",
        { path: "artifacts/guide.md", content: "# Guide\nDraft" },
      ));
    completeMock.mockResolvedValueOnce({
      content: "I could not create the file directly in this turn, so I am stopping the tool loop and reporting the available result.",
      tool_calls: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: "stop",
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const chunks: string[] = [];
    const result = await runTurn({
      session,
      userMessage: "Research current hardware components and create a downloadable file with the answer.",
      onChunk: (text) => chunks.push(text),
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("stopping the tool loop");
    expect(chunks).toEqual(["I could not create the file directly in this turn, so I am stopping the tool loop and reporting the available result."]);
    expect(chunks.join("")).not.toContain("provisional artifact draft");
    expect(streamMock).toHaveBeenCalledTimes(2);
    // The synthesis; and, before the runtime builds the missing file itself, whether it belongs here (agent/work-elsewhere.ts).
    const asked = completeMock.mock.calls.map((args) => String((args as unknown as [Array<{ content: unknown }>])[0][0]!.content));
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBe(STILL_TO_BE_MADE_SYSTEM);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "assistant_text_suppressed", details: "tool_call_response" }),
    ]));
    expect(result.performance?.finishReason).toBe("all_tool_calls_blocked");
    expect(logAudit).toHaveBeenCalledWith(
      "assistant_text_with_tool_calls_suppressed",
      expect.objectContaining({ toolNames: ["write_file"] }),
      expect.objectContaining({ severity: "warn" }),
    );
    expect(logAudit).toHaveBeenCalledWith(
      "tool_loop_detected",
      expect.objectContaining({ reason: "all_tool_calls_blocked" }),
      expect.objectContaining({ severity: "warn" }),
    );
  });

  it("breaks to forced synthesis after two consecutive delegation failures (warden stop is structural, not advisory)", async () => {
    // The model keeps trying to delegate and every delegation fails. The warden's
    // "[WARDEN STOP — FORCED SYNTHESIS]" message used to only ASK the model to stop —
    // a model that ignores it (or varies the delegation tool so the loop detectors
    // don't trip) churned to the iteration cap. At max effort (turnTimeoutMs:0) that was
    // a multi-minute run with sustained event-loop lag and no answer (audit 0602f246).
    // The warden now BREAKS to forceSynthesis after the 2nd consecutive failure.
    streamMock.mockImplementation(() => createDelegateToolCallStream("call_fail", {
      agentName: "researcher",
      // Non-source-sensitive phrasing so the delegation isn't rewritten/rerouted.
      task: "Summarize how StarlingAI can improve itself.",
    }));
    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Sub-agent produced no final response.",
      metadata: {
        agentName: "researcher",
        attemptedAgents: ["researcher"],
        delegationSucceeded: false,
        delegationOutcome: "failure",
      },
    }));
    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({ session, userMessage: "Summarize how StarlingAI can improve itself." });

    expect(result.blocked).toBe(false);
    expect(result.performance?.finishReason).toBe("delegation_failures_terminal");
    // Broke after the 2nd consecutive failure — did NOT churn to the iteration/per-turn cap.
    expect(delegateExecuteMock).toHaveBeenCalledTimes(2);
  });

  it("forces synthesis when the model tries to delegate again after synthesis was already required", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("chart_1", {
          task: "Show a chart of the average monthly temperature for Dresden, Germany, for the previous year.",
        });
      }

      return createDelegateToolCallStream("chart_2", {
        task: "Extract the specific monthly average temperatures for Dresden, Germany, for 2025 from the identified sources.",
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Delegated result from ephemeral:weather_chart_generator — TASK COMPLETED.",
        "IMPORTANT: Relay ALL specific details from the evidence below (names, numbers, values) in your answer. Do NOT paraphrase with different numbers or names.",
        "Observed evidence:",
        "The search results provide general historical averages but do not contain the specific, month-by-month average temperature data for last year (2025) required to generate a chart. The fetched URLs failed.",
        "",
        "I cannot generate the chart without the specific monthly data for 2025.",
      ].join("\n"),
      metadata: {
        agentName: "ephemeral:weather_chart_generator",
        attemptedAgents: ["ephemeral:weather_chart_generator"],
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "can you show me a chart of the average temperature of each month last year in dresden (germany)",
    });

    expect(result.blocked).toBe(false);
    // The mock synthesis returns the literal "synthesized" — a 12-char
    // reply that the runtime now correctly recognizes as underpowered
    // when substantial delegated evidence is available.  In that case
    // the response is the evidence-backstop content rather than the
    // synthesis fragment.  This is the fix for "all info gathered but
    // no answer" turns: the user gets the actual evidence the agent
    // collected, not a 50-100 char apology.  The guardrail still fires
    // and synthesis is still attempted — only the FINAL response prefers
    // evidence over a stub-length synthesis output.
    expect(result.response).toContain("Delegated result from ephemeral:weather_chart_generator");
    expect(result.response).toContain("specific, month-by-month average temperature data for last year (2025)");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "synthesis_required", details: "post_orchestration_tool_call_rejected" }),
    ]));
  });

  it("uses rich delegated evidence directly when the model tries another delegation after synthesis is required", async () => {
    // Exercise the recovery machinery, not the single-deliverable relay (cost-center 2).
    getConfig().orchestration.relaySingleDeliverable = false;
    const richEvidence = [
      "# Verified integration guide",
      "",
      ...Array.from({ length: 16 }, (_, index) => `- Evidence item ${index + 1}: The inspected integration keeps the confirmed endpoint, credential scope, and retry behavior aligned with source-backed detail ${index + 1}.`),
      "",
      "Use the centralized configuration path for the quality-focused build.",
    ].join("\n");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("integration_1", {
          task: "Research the service integration design.",
        });
      }

      return createDelegateToolCallStream("integration_2", {
        task: "Repeat the same integration research again.",
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Delegated result from researcher — TASK COMPLETED.",
        "Observed evidence:",
        richEvidence,
      ].join("\n"),
      metadata: {
        agentName: "researcher",
        attemptedAgents: ["researcher"],
        delegationSucceeded: true,
        delegationOutcome: "success",
        terminalState: "completed",
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Create a source-backed integration guide for the service deployment.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("Verified integration guide");
    expect(result.response).toContain("Evidence item 16");
    expect(result.performance?.finishReason).toBe("synthesis_required_tool_call_rejected");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("wraps raw workspace config dumps as failed maintenance evidence", () => {
    const rawConfigDump = [
      ".starlingai/ agent_outcomes.ndjson README.md agents/ 10-core-agents.jsonc 21-orchestration.jsonc jobs/ 10-jobs.jsonc scenes/ 10-scenes.jsonc",
      "",
      "{ \"subAgents\": { \"browser_agent\": { \"model\": { \"primary\": \"lmstudio/qwen/qwen3.6-35b-a3b\" }, \"systemPrompt\": \"You are a browser automation specialist.\" } } }",
      "",
      "#### Tool Calls",
      "- list_files",
      "- read_file",
    ].join("\n");

    const visible = buildModelVisibleToolResult("delegate_to_agent", rawConfigDump, {
      agentName: "prompt_optimizer",
      attemptedAgents: ["swarm_maintainer", "coder", "prompt_optimizer"],
      delegationSucceeded: true,
      delegationOutcome: "partial",
      terminalState: "completed",
    });

    expect(visible).toContain("TASK FAILED");
    expect(visible).toContain("only returned raw workspace/config read output");
    expect(visible).not.toContain(".starlingai/");
    expect(visible).not.toContain("10-core-agents.jsonc");
  });

  it("uses workflow-execution evidence directly when the model tries another delegation after synthesis is required", async () => {
    // Regression: when run_workflow returns a substantive dossier and the
    // model then emits another tool call past [SYNTHESIS REQUIRED], the
    // terminal-evidence backstop must prefer the workflow dossier over the
    // suppressed preamble text. Previously the backstop only matched
    // delegate_to_agent / parallel_delegate / run_task_graph results, so
    // workflow output was treated as "no evidence available" and the user
    // received a 222-char "let me research…" preamble instead of the 14k
    // dossier the workflow had already produced.
    const workflowDossier = [
      "# Portable ESP32 audio recorder dossier",
      "",
      ...Array.from({ length: 16 }, (_, index) => `- Component decision ${index + 1}: verified part, datasheet URL, and rationale captured for slice ${index + 1}.`),
      "",
      "Final recommended bill of materials and pin layout follow above.",
    ].join("\n");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("wf_run_1", "run_workflow", {
          name: "deep_research",
          workflowType: "scene",
          params: { topic: "Portable ESP32 audio recorder" },
        });
      }

      return createDelegateToolCallStream("post_synth_delegate", {
        agentName: "mission_coordinator",
        task: "Re-run the same research again.",
      });
    });

    const workflowExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Workflow deep_research [scene] completed. Executed steps: 1/1.",
        "IMPORTANT: Treat this as executed workflow output, not a plan.",
        "Observed evidence:",
        workflowDossier,
      ].join("\n"),
      metadata: {
        workflowName: "deep_research",
        workflowType: "scene",
        blocked: false,
        toolCallsExecuted: 2,
        stepCount: 1,
      },
    }));

    registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: workflowExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    try {
      const result = await runTurn({
        session,
        userMessage: "Build me a portable ESP32 recorder dossier with components and a layout.",
      });

      expect(result.blocked).toBe(false);
      expect(result.response).toContain("Portable ESP32 audio recorder dossier");
      expect(result.response).toContain("Component decision 16");
      expect(result.performance?.finishReason).toBe("synthesis_required_tool_call_rejected");
      expect(workflowExecuteMock).toHaveBeenCalledTimes(1);
    } finally {
      unregisterTool("run_workflow");
    }
  });

  it("reformats the raw shared-facts dump into a readable answer when the warden stop's synthesis comes back empty", async () => {
    // Regression: when a delegation timed out and only auto-shared findings
    // (e.g. multiple `auto_researcher_web_search_xxx` shared facts) survive,
    // the evidence path used to surface the raw bullet dump
    // verbatim — `- auto_researcher_web_search_<hash>: [researcher/web_search]
    // ...` lines truncated mid-word at "...". The user saw what looked like
    // debug output instead of an answer. The runtime now strips the
    // `auto_xxx:` keys and the `[agent/tool]` tags, finishes truncated text
    // at sentence/word boundaries, and adds a clear preamble explaining the
    // run stopped. After the warden stop the model is asked first (session fe2d1c29);
    // here its reply is empty, so the findings are the answer.
    completeMock.mockResolvedValueOnce({
      content: "",
      tool_calls: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: "stop",
    });
    const sessionId = "sess-shared-facts-readability-regression";
    const {
      AgentSession: FreshAgentSession,
      runTurn: freshRunTurn,
      registerTool: freshRegisterTool,
    } = await loadFreshRuntimeForToolMode("orchestration_only");
    const { writeSharedFact, resetSharedMemoryForTests } = await import("../swarm/memory.js");
    await resetSharedMemoryForTests();

    const session = new FreshAgentSession({
      sessionId,
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    // Pre-populate the parent session's shared facts the way the auto-share
    // mechanism would after a sub-sub-agent collected web_search evidence.
    // The follow-up partial-timeout delegation surfaces no usable inline
    // evidence, so the runtime falls back to these shared facts.
    await writeSharedFact(
      sessionId,
      "auto_researcher_web_search_aaa",
      "[researcher/web_search] **Web Search Results for:** \"ESP32-S3 I2S PDM microphone input\" (via searxng) **integration of multiple microphones in same ESP32-S3 I2S interface** https://electronics.stackexchange.com/questions/698757 The ESP32 supports 8 channels as four data wires sending 2 I2S channels each. **I2S Audio Interface of ESP32** https://circuitlabs.net/i2s-audio-interface-of-esp32/ Learn to use the I2S interface for digital audio input and output. **ESP32 + multiple i2S MEMS microphones** https://forum.arduino.cc/t/esp32-multiple-i2s-mems-microphones/623438 Connect one I/O pin for each INMP441 to the CHIPEN pin and...",
    );
    await writeSharedFact(
      sessionId,
      "auto_researcher_web_search_bbb",
      "[researcher/web_search] **Web Search Results for:** \"microphone array beamforming\" (via searxng) **Design of a ceiling-microphone array for speech applications** https://www.ikt.uni-hannover.de/fileadmin/ikt/D_Forschung/D_Publikationen/DAGA2017_Mortsiefer.pdf A microphone array increases the speech intelligibility in challenging acoustic situations by creating a highly directive pick-up pattern that captures...",
    );

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("interrupted_research", {
          agentName: "mission_coordinator",
          task: "Research a portable hardware project.",
        });
      }
      return createDelegateToolCallStream("post_synth_search", {
        agentName: "researcher",
        task: "Look it up again.",
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Delegated result from mission_coordinator — PARTIAL PROGRESS (TIMEOUT).",
        "IMPORTANT: The specialist timed out.",
        "Observed evidence:",
        "Task is already running via mission_coordinator.",
      ].join("\n"),
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        delegationOutcome: "partial",
        terminalState: "timeout",
      },
    }));

    freshRegisterTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    try {
      const result = await freshRunTurn({
        session,
        userMessage: "ich möchte ein sehr portables, batterie powered aufnahmegerät bauen mit einem ESP32 und einem array of 5 microphones. what improvements would you add to have the best quality for transcription",
      });

      expect(result.blocked).toBe(false);
      // The user-facing message must NOT contain raw shared-fact keys or the
      // `[agent/tool]` provenance tag — those are debug artifacts.
      expect(result.response).not.toMatch(/auto_researcher_web_search_/);
      expect(result.response).not.toContain("[researcher/web_search]");
      // It MUST contain the actual research evidence so the user sees value.
      expect(result.response).toContain("ESP32");
      expect(result.response).toContain("microphone array");
      // And it must be wrapped with a clear preamble explaining the situation.
      expect(result.response).toContain("Der Lauf wurde abgebrochen, bevor die Aufgabe fertig war.");
      // A bullet's dash split from its key was its own empty "- -" bullet (session fe2d1c29).
      expect(result.response).not.toMatch(/^-\s*-?\s*$/m);
      expect(result.response).not.toMatch(/^- -/m);
      // Two consecutive failed delegations trip the warden hard-stop; the model is asked for the
      // answer, and with its reply empty the shared-facts backstop reformats the dump.
      expect(result.performance?.finishReason).toBe("delegation_failures_terminal");
      expect(completeMock).toHaveBeenCalledTimes(1);
    } finally {
      await resetSharedMemoryForTests();
    }
  });

  it("lets the model answer after the warden stop instead of shipping the shared findings (fe2d1c29)", async () => {
    // A mail task: mail_agent read the mails and saved the attachment, the signing step never ran,
    // and two failed delegations tripped the warden stop. The bypass shipped the read mails, under
    // a "research was interrupted" preamble, as the answer to a signing request. The model has
    // the failed delegations' results; the shared findings do not. Its reply ships, short as it is.
    const answer = "Die Mail von Mira Lindqvist habe ich gefunden und den Anhang gespeichert. Unterschrieben ist das Dokument noch nicht: dieser Schritt ist fehlgeschlagen.";
    completeMock.mockResolvedValueOnce({
      content: answer,
      tool_calls: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: "stop",
    });
    const sessionId = "sess-warden-stop-model-answers";
    const {
      AgentSession: FreshAgentSession,
      runTurn: freshRunTurn,
      registerTool: freshRegisterTool,
    } = await loadFreshRuntimeForToolMode("orchestration_only");
    const { writeSharedFact, resetSharedMemoryForTests } = await import("../swarm/memory.js");
    await resetSharedMemoryForTests();
    const session = new FreshAgentSession({
      sessionId,
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });
    for (const [key, mail] of [
      ["auto_mail_agent_mail_read_aaa", "From: Mira Lindqvist <mira@kontor.example.test> Subject: Liefervereinbarung zur Unterschrift. Hallo, anbei die Liefervereinbarung für das Kräuterkontor Moosgrund, bitte unterschrieben zurück. Viele Grüße, Mira"],
      ["auto_mail_agent_mail_read_bbb", "From: Mira Lindqvist <mira@kontor.example.test> Subject: Re: Liefertermine. Die neuen Liefertermine stehen fest, die Tabelle hängt an. Bitte bis Freitag prüfen, ob die Mengen für das Lager in Moosgrund passen."],
      ["auto_mail_agent_mail_search_ccc", "3 mails from Mira Lindqvist in INBOX: Liefervereinbarung zur Unterschrift; Re: Liefertermine; Rechnung März. The newest carries one PDF attachment, Liefervereinbarung.pdf, 2 pages."],
      ["auto_mail_agent_mail_read_ddd", "From: Mira Lindqvist <mira@kontor.example.test> Subject: Rechnung März. Anbei die Rechnung für März. Zahlbar innerhalb von 14 Tagen ohne Abzug auf das bekannte Konto des Kräuterkontors."],
    ] as const) {
      await writeSharedFact(sessionId, key, `[mail_agent/${key.includes("search") ? "mail_search" : "mail_read"}] ${mail}`);
    }

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      return createDelegateToolCallStream(`mail_attempt_${llmCallCount}`, {
        agentName: "mail_agent",
        task: "Find the newest mail from Mira Lindqvist and sign its attachment.",
      });
    });
    freshRegisterTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => ({
        success: false,
        output: "",
        error: "Delegated agent 'mail_agent' produced a narrative-only result (never executed any work tool).",
        metadata: { agentName: "mail_agent", attemptedAgents: ["mail_agent"], delegationSucceeded: false },
      })),
    });

    try {
      const result = await freshRunTurn({
        session,
        userMessage: "Such die neueste Mail von Mira Lindqvist und unterschreib den Anhang.",
      });

      expect(result.performance?.finishReason).toBe("delegation_failures_terminal");
      expect(completeMock).toHaveBeenCalledTimes(1);
      expect(result.response).toBe(answer);
      expect(result.response).not.toContain("Liefertermine");
    } finally {
      await resetSharedMemoryForTests();
    }
  });

  it("reformats a coordinator-baked shared-facts dump (read_shared_facts shape) into a readable answer", async () => {
    // Regression: when a coordinator's final synthesis times out at the LLM
    // provider after collecting shared findings, its partial-progress output
    // bakes the raw `read_shared_facts` tool result into the evidence
    // snippet. The delegation tool result that reaches the main assistant
    // then contains `- read_shared_facts: ## Shared Session Facts (N)
    // **auto_xxx**: <value> **auto_yyy**: <value> ...` on a single flattened
    // line. The previous formatter only matched `- auto_xxx:` shape, so this
    // shape went straight to the user as debug output.
    const sessionId = "sess-coordinator-baked-shared-facts-regression";
    const {
      AgentSession: FreshAgentSession,
      runTurn: freshRunTurn,
      registerTool: freshRegisterTool,
    } = await loadFreshRuntimeForToolMode("orchestration_only");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("baked_shared_facts", {
          agentName: "mission_coordinator",
          task: "Research a portable hardware project.",
        });
      }
      return createDelegateToolCallStream("post_synth_search", {
        agentName: "researcher",
        task: "Look it up again.",
      });
    });

    const sharedFactsBakedEvidence = [
      "- read_shared_facts: ## Shared Session Facts (5) **auto_researcher_web_search_v2wtqq**: [researcher/web_search] **Web Search Results for:** \"USB-C battery charging module portable device TP4056 BQ24743 alternatives 2025\" (via searxng) **Battery Charging Module Type C: Best Picks for 2025 - Accio** https://www.accio.com/plp/battery-charging-module-type-c Find top-rated battery charging modules with USB PD support. **auto_researcher_web_search_aaa**: [researcher/web_search] **Web Search Results for:** \"ESP32 PDM I2S microphone interface\" (via searxng) **integration of multiple microphones in same ESP32-S3 I2S interface** https://electronics.stackexchange.com/questions/698757 The ESP32 supports 8 channels as four data wires sending 2 I2S channels each. **auto_researcher_web_search_bbb**: [researcher/web_search] **Web Search Results for:** \"IM73A135V01 MEMS microphone\" (via searxng) **IM73A135V01 Datasheet (PDF) - Infineon** https://www.alldatasheet.com/datasheet-pdf/pdf/1388108/INFINEON/IM73A135V01.html",
    ].join("\n");

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Delegated result from mission_coordinator — PARTIAL PROGRESS (TIMEOUT).",
        "IMPORTANT: The specialist timed out.",
        "Observed evidence:",
        sharedFactsBakedEvidence,
      ].join("\n"),
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        delegationOutcome: "partial",
        terminalState: "timeout",
      },
    }));

    freshRegisterTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new FreshAgentSession({
      sessionId,
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRunTurn({
      session,
      userMessage: "ich möchte ein sehr portables, batterie powered aufnahmegerät bauen mit einem ESP32 und einem array of 5 microphones. what improvements would you add to have the best quality for transcription",
    });

    expect(result.blocked).toBe(false);
    // The user-facing message must NOT contain raw shared-fact keys, the
    // `[agent/tool]` provenance tag, or the `## Shared Session Facts`
    // / `read_shared_facts:` framing — those are all debug artifacts.
    expect(result.response).not.toMatch(/auto_researcher_web_search_/);
    expect(result.response).not.toContain("[researcher/web_search]");
    expect(result.response).not.toContain("## Shared Session Facts");
    expect(result.response).not.toMatch(/^- read_shared_facts:/m);
    // It MUST contain the actual research evidence so the user sees value.
    expect(result.response).toContain("ESP32");
    expect(result.response).toContain("IM73A135V01");
    expect(result.response).toContain("USB");
    // And it must be wrapped with a clear preamble explaining the situation.
    expect(result.response).toContain("Der Lauf wurde abgebrochen, bevor die Aufgabe fertig war.");
    expect(result.performance?.finishReason).toBe("synthesis_required_tool_call_rejected");
  });

  it("reformats read_shared_facts-prefixed delegated evidence with plain auto keys", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("hardware_research_partial_1", {
          agentName: "mission_coordinator",
          task: "Research portable recorder hardware.",
        });
      }
      return createDelegateToolCallStream("hardware_research_partial_2", {
        agentName: "researcher",
        task: "Retry the same hardware research.",
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Delegated result from mission_coordinator — PARTIAL PROGRESS (TIMEOUT).",
        "IMPORTANT: The specialist timed out.",
        "Observed evidence:",
        "- read_shared_facts: ## Shared Session Facts (2) auto_researcher_web_search_mic: [researcher/web_search] Web Search Results for: \"IM73A135V01 MEMS microphone datasheet\" (via searxng) IM73A135V01 Datasheet(PDF) - Infineon Technologies AG https://www.alldatasheet.com/datasheet-pdf/pdf/1388108/INFINEON/IM73A135V01.html The IM73A135V01 is designed for high-performance audio capture. auto_researcher_web_search_esp32: [researcher/web_search] Web Search Results for: \"ESP32 PDM I2S microphone interface support\" (via searxng) I2S Audio Interface of ESP32 https://circuitlabs.net/i2s-audio-interface-of-esp32/ Learn to use the I2S interface for digital audio input and output.",
      ].join("\n"),
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        delegationOutcome: "partial",
        terminalState: "timeout",
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "ich brauche ein portables ESP32 Aufnahmegeraet und will wissen ob IM73A135V01 passt",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("Der Lauf wurde abgebrochen, bevor die Aufgabe fertig war.");
    expect(result.response).toContain("IM73A135V01 Datasheet(PDF) - Infineon Technologies AG");
    expect(result.response).toContain("I2S Audio Interface of ESP32");
    expect(result.response).not.toContain("read_shared_facts:");
    expect(result.response).not.toContain("auto_researcher_web_search_");
    expect(result.response).not.toContain("[researcher/web_search]");
    expect(result.performance?.finishReason).toBe("synthesis_required_tool_call_rejected");
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces extracted evidence instead of raw timeout scaffolding when a partial delegation is forced to synthesize", async () => {
    const extractedEvidence = Array.from(
      { length: 6 },
      (_, index) => `- Verified integration finding ${index + 1}: the coordinator recovered source-backed snippet ${index + 1} with concrete endpoint and retry guidance for the deployment.`,
    ).join("\n");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("integration_partial_1", {
          agentName: "mission_coordinator",
          task: "Research the portable service integration design.",
        });
      }

      return createDelegateToolCallStream("integration_partial_2", {
        agentName: "mission_coordinator",
        task: "Retry the same integration design mission again.",
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Sub-agent 'mission_coordinator' timed out after 480000ms",
        "Partial progress before interruption:",
        `- parallel_1 [completed] Integration slice via researcher | ${extractedEvidence}`,
        "- task_1 [running] Final synthesis via mission_coordinator",
        "- Tool calls executed: 4 (search_agents, search_workflows, parallel_delegate, read_shared_facts)",
        "- Iterations completed: 3",
        "Recovered evidence snippets from completed tools:",
        "- search_agents: No agents matched \"service integration endpoint retry configuration deployment\".",
      ].join("\n"),
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        delegationOutcome: "partial",
        terminalState: "timeout",
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Design a source-backed portable service integration.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("Verified integration finding 6");
    expect(result.response).not.toContain("Sub-agent 'mission_coordinator' timed out");
    expect(result.response).not.toContain("Tool calls executed:");
    expect(result.response).not.toContain("Iterations completed:");
    expect(result.performance?.finishReason).toBe("synthesis_required_tool_call_rejected");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("uses short single-line partial delegated evidence instead of the generic fallback after synthesis-required rejection", async () => {
    const shortPartialEvidence = "Verified implementation direction: keep the external endpoint as an unverified candidate until the inspected deployment confirms it; plan local buffering plus explicit sync rather than assuming continuous connectivity.";

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("integration_partial_inline_1", {
          agentName: "mission_coordinator",
          task: "Research the portable integration design.",
        });
      }

      return createDelegateToolCallStream("integration_partial_inline_2", {
        agentName: "mission_coordinator",
        task: "Retry the same integration design mission again.",
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Sub-agent 'mission_coordinator' produced no final response after substantive work.",
        `Partial progress before interruption: - parallel_1 [partial] Integration research | ${shortPartialEvidence}`,
      ].join("\n"),
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        delegationOutcome: "partial",
        terminalState: "completed",
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Design a source-backed portable service integration.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("external endpoint as an unverified candidate");
    expect(result.response).toContain("explicit sync");
    expect(result.response).not.toContain("I wasn't able to generate a usable reply for that turn");
    expect(result.performance?.finishReason).toBe("synthesis_required_tool_call_rejected");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledTimes(1);
  });

  it("uses shared findings as the generic terminal backstop when delegated progress is only status chatter", async () => {
    const sessionId = "sess-generic-shared-fact-backstop";
    const {
      AgentSession: FreshAgentSession,
      runTurn: freshRunTurn,
      registerTool: freshRegisterTool,
    } = await loadFreshRuntimeForToolMode("orchestration_only");
    const { writeSharedFact } = await import("../swarm/memory.js");

    await writeSharedFact(
      sessionId,
      "verified_sync_endpoint",
      "Verified endpoint: http://internal-gateway:8787. Sync worker keeps a local retry queue before OTA upload so failed batches can be retried without losing captured audio.",
    );

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("delegate_generic_shared_fact_1", {
          agentName: "mission_coordinator",
          task: "Inspect the deployment integration behavior.",
        });
      }

      return createDelegateToolCallStream("delegate_generic_shared_fact_2", {
        agentName: "mission_coordinator",
        task: "Retry the same deployment integration investigation.",
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Sub-agent 'mission_coordinator' timed out after 480000ms",
        "Partial progress before interruption:",
        "- search_workflows [partial] No workflows matched \"deployment integration retry architecture\" strongly enough.",
        "- search_agents [partial] No agents matched \"deployment integration endpoint ownership\".",
      ].join("\n"),
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        delegationOutcome: "partial",
        terminalState: "timeout",
      },
    }));

    freshRegisterTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new FreshAgentSession({
      sessionId,
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRunTurn({
      session,
      userMessage: "Summarize the deployment integration and retry behavior.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("http://internal-gateway:8787");
    expect(result.response).toContain("local retry queue");
    expect(result.response).not.toContain("No workflows matched");
    expect(result.response).not.toContain("No agents matched");
    // Two consecutive partial/chatter delegations now trip the warden hard-stop
    // (delegation_failures_terminal) one iteration before the synthesis-required path
    // would have; the shared-facts evidence backstop still surfaces (see set above).
    expect(result.performance?.finishReason).toBe("delegation_failures_terminal");
    expect(streamMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(streamMock.mock.calls.length).toBeLessThanOrEqual(3);
    expect(delegateExecuteMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(delegateExecuteMock.mock.calls.length).toBeLessThanOrEqual(2);
    expect(completeMock).toHaveBeenCalledTimes(1);
  });

  it("uses shared findings instead of source-sensitive delegation scaffolding in generic terminal recovery", async () => {
    const sessionId = "sess-generic-source-echo-backstop";
    const {
      AgentSession: FreshAgentSession,
      runTurn: freshRunTurn,
      registerTool: freshRegisterTool,
    } = await loadFreshRuntimeForToolMode("orchestration_only");
    const { writeSharedFact } = await import("../swarm/memory.js");

    await writeSharedFact(
      sessionId,
      "verified_microphone_identity",
      "Verified evidence so far: IM73A135V01 is an Infineon analog MEMS microphone candidate. Interface, array topology, ESP32 wiring, and the remaining BOM still need current-source verification.",
    );

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("delegate_source_echo_1", {
          agentName: "mission_coordinator",
          task: "Research the portable recorder hardware design.",
        });
      }

      return createDelegateToolCallStream("delegate_source_echo_2", {
        agentName: "mission_coordinator",
        task: "Retry the same portable recorder hardware design mission.",
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Sub-agent 'mission_coordinator' produced no final response after substantive work.",
        "Partial progress before interruption:",
        "- parallel_delegate [partial] **[researcher]**: ich möchte ein sehr portables, batterie powered aufnahmegerät bauen via mission_coordinator SOURCE-SENSITIVE DELEGATION SLICE 1/4",
      ].join("\n"),
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        delegationOutcome: "partial",
        terminalState: "completed",
      },
    }));

    freshRegisterTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new FreshAgentSession({
      sessionId,
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRunTurn({
      session,
      userMessage: "Verify the recorder hardware design and microphone choice with current evidence.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("Infineon analog MEMS microphone candidate");
    expect(result.response).toContain("still need current-source verification");
    expect(result.response).not.toContain("SOURCE-SENSITIVE DELEGATION SLICE");
    expect(result.response).not.toContain("ich möchte ein sehr portables");
    // Warden hard-stop after the 2nd consecutive failed delegation (was the
    // synthesis-required path one iteration later); shared findings still surface.
    expect(result.performance?.finishReason).toBe("delegation_failures_terminal");
    expect(streamMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(streamMock.mock.calls.length).toBeLessThanOrEqual(3);
    expect(delegateExecuteMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(delegateExecuteMock.mock.calls.length).toBeLessThanOrEqual(2);
    expect(completeMock).toHaveBeenCalledTimes(1);
  });

  it("preserves substantive delegated evidence over an underpowered rewrite when evidence contains future-action phrasing", async () => {
    const coordinatorSynthesis = [
      "## Verified integration notes",
      "",
      "The delegated run collected concrete evidence from inspected service configuration and runtime logs.",
      "I will now summarize the confirmed operational details:",
      "",
      "- **Service**: gateway",
      "- **Observed status**: healthy",
      "- **Configured endpoint**: http://internal-gateway:8787",
      "- **Required follow-up**: update the client to use the configured endpoint value exactly as observed.",
      "- **Risk**: using a stale host value causes all dependent requests to fail before authentication.",
      "",
      "**Design implication**: keep endpoint configuration centralized and do not duplicate it in callers.",
      "Ich werde die Ergebnisse als finales Resultat übergeben.",
    ].join("\n");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("coordinator_1", {
          agentName: "mission_coordinator",
          task: "Verify the service integration settings from inspected runtime evidence.",
        });
      }
      // Model tries to delegate again after [SYNTHESIS REQUIRED] is injected
      return createDelegateToolCallStream("coordinator_2", {
        agentName: "mission_coordinator",
        task: "Retry the same verification again.",
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: coordinatorSynthesis,
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        delegationOutcome: "partial",
        terminalState: "timeout",
      },
    }));

    // The default completeMock returns "synthesized" (12 chars) — an underpowered stub.
    // The fix ensures rewriteTerminalResponseIfNeeded falls back to the original evidence
    // rather than using this stub as the final answer.

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Check the service integration settings and summarize the confirmed endpoint.",
    });

    expect(result.blocked).toBe(false);
    // The delegated evidence (which contains the real answer) must be surfaced,
    // NOT the "synthesized" (12-char) stub returned by the default completeMock.
    expect(result.response).toContain("gateway");
    expect(result.response).toContain("http://internal-gateway:8787");
    expect(result.response).not.toContain("synthesized");
    expect(result.performance?.finishReason).toBe("synthesis_required_tool_call_rejected");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    // forceSynthesis is called because the evidence contains future-action
    // phrasing, but the underpowered rewrite is discarded.
    expect(completeMock).toHaveBeenCalledTimes(1);
  });

  it("rejects tool-free continuation promises after an unfinished delegated server action and forces a retry delegation", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createTextStream("Ich habe den Befehl korrigiert und fuehre den Neustart nun aus.");
      }
      if (llmCallCount === 2) {
        return createDelegateToolCallStream("retry_shell_1", {
          agentName: "shell_agent",
          task: "Retry the docker compose restart on n8n-server using the user's corrected CamelCase path hint.",
        });
      }
      return createTextStream("Der Neustart wurde mit der korrigierten Vorgabe erneut angestossen.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Delegated result from shell_agent — TASK COMPLETED.",
        "IMPORTANT: Relay ALL specific details from the evidence below.",
        "Observed evidence:",
        "Restart command accepted on the remote host.",
      ].join("\n"),
      metadata: {
        agentName: "shell_agent",
        attemptedAgents: ["shell_agent"],
        delegationSucceeded: true,
        delegationOutcome: "success",
        terminalState: "completed",
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "prior_delegate_1",
        type: "function",
        function: {
          name: "delegate_to_agent",
          arguments: JSON.stringify({ agentName: "shell_agent", task: "Restart the n8n container using docker compose." }),
        },
      }],
    } as any);
    session.addMessage({
      role: "tool",
      content: [
        "Delegated result from shell_agent — PARTIAL RESULT.",
        "IMPORTANT: Use the evidence below and say clearly that the delegated work was interrupted or incomplete.",
        "Observed evidence:",
        "Good, the SSH connection works. Now let me try to find the docker-compose.yml file:",
      ].join("\n"),
      tool_call_id: "prior_delegate_1",
      metadata: {
        agentName: "shell_agent",
        delegationOutcome: "partial",
        terminalState: "max_iterations",
      },
    } as any);
    session.addMessage({
      role: "assistant",
      content: "Der Shell-Agent hat die Verbindung hergestellt, aber die Aktion wurde unterbrochen.",
    });

    const result = await runTurn({
      session,
      userMessage: "versuche es noch einmal und vergiss nicht \"testuser\" wird in Camelcase geschrieben",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("korrigierten Vorgabe erneut angestossen");
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(streamMock).toHaveBeenCalledTimes(3);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "delegation_required", details: "tool_free_continuation_promise_rejected" }),
    ]));
  });

  it("rewrites terminal synthesis that falsely promises another orchestration step", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("chart_1", {
          task: "Show a chart of the average monthly temperature for Germany for 2025.",
        });
      }

      return createDelegateToolCallStream("chart_2", {
        task: "Extract the specific monthly values from the identified DWD directory.",
      });
    });

    completeMock
      .mockResolvedValueOnce({
        content: "Ich werde nun den file_analyst beauftragen, das Verzeichnis 04_Apr/ zu untersuchen.",
        tool_calls: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        finishReason: "stop",
      })
      .mockResolvedValueOnce({
        content: "Die Datenquelle und die relevanten 2025-Verzeichnisse wurden identifiziert, aber die numerischen Monatswerte wurden in diesem Turn nicht extrahiert.",
        tool_calls: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        finishReason: "stop",
      });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: [
        "Delegated result from ephemeral:dwd_data_extractor — TASK COMPLETED.",
        "IMPORTANT: Relay ALL specific details from the evidence below (names, numbers, values) in your answer. Do NOT paraphrase with different numbers or names.",
        "Observed evidence:",
        "The directory listing for https://opendata.dwd.de/climate_environment/CDC/grids_germany/monthly/air_temperature_mean/ contains subdirectories named by month.",
      ].join("\n"),
      metadata: {
        agentName: "ephemeral:dwd_data_extractor",
        attemptedAgents: ["ephemeral:dwd_data_extractor"],
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "show me the average monthly temperature chart for germany last year",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("Die Datenquelle und die relevanten 2025-Verzeichnisse wurden identifiziert, aber die numerischen Monatswerte wurden in diesem Turn nicht extrahiert.");
    expect(result.response).not.toMatch(/ich werde nun|file_analyst/i);
    expect(completeMock).toHaveBeenCalledTimes(2);
  });

  it("resynthesizes empty direct replies instead of surfacing a no-response placeholder", async () => {
    streamMock.mockImplementation(() => createTextStream(""));

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Eine Zusammenfassung der wichtigsten Ereignisse",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("synthesized");
    expect(result.response).not.toBe("(no response)");
    expect(completeMock).toHaveBeenCalledTimes(1);
  });

  it("continues the same turn when delegated evidence exposes a concrete new follow-up action", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("weather_1", {
          task: "Locate the official monthly Germany temperature source for 2025.",
        });
      }
      if (llmCallCount === 2) {
        return createDelegateToolCallStream("weather_2", {
          task: "Fetch the contents of the first identified monthly directory and extract the raw values.",
        });
      }
      return createTextStream("The data source was identified, the first monthly directory was inspected, and the raw values were extracted.");
    });

    let delegatedCallCount = 0;
    const delegateExecuteMock = vi.fn(async () => {
      delegatedCallCount += 1;
      if (delegatedCallCount === 1) {
        return {
          success: true,
          output: [
            "Delegated result from ephemeral:dwd_data_extractor — TASK COMPLETED.",
            "IMPORTANT: Relay ALL specific details from the evidence below (names, numbers, values) in your answer. Do NOT paraphrase with different numbers or names.",
            "Observed evidence:",
            "The directory listing for the DWD monthly temperature path contains month-named subdirectories for 2025.",
            "The next logical step is to fetch the contents of the first relevant directory to determine the actual data file format and extract the raw numerical values.",
          ].join("\n"),
          metadata: {
            agentName: "ephemeral:dwd_data_extractor",
            attemptedAgents: ["ephemeral:dwd_data_extractor"],
            delegationSucceeded: true,
            terminalState: "completed",
          },
        };
      }

      return {
        success: true,
        output: [
          "Delegated result from file_analyst — TASK COMPLETED.",
          "IMPORTANT: Relay ALL specific details from the evidence below (names, numbers, values) in your answer. Do NOT paraphrase with different numbers or names.",
          "Observed evidence:",
          "The first relevant monthly directory was inspected and the raw values were extracted successfully.",
        ].join("\n"),
        metadata: {
          agentName: "file_analyst",
          attemptedAgents: ["file_analyst"],
          delegationSucceeded: true,
          terminalState: "completed",
        },
      };
    });

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "show me the average monthly temperature chart for germany last year",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("The data source was identified, the first monthly directory was inspected, and the raw values were extracted.");
    expect(streamMock).toHaveBeenCalledTimes(3);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(2);
    expect(result.guardrailEvents).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "synthesis_required", details: "post_orchestration_tool_call_rejected" }),
    ]));
  });

  it("blocks hallucinated direct computer tools on owned-computer-access turns", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("desktop_1", "computer_snapshot", {});
      }
      return createTextStream("I should delegate to the desktop specialist instead.");
    });

    const directComputerTool = vi.fn(async () => ({
      success: true,
      output: "should not run",
    }));

    registerTool({
      name: "computer_snapshot",
      description: "Take a desktop snapshot.",
      parameters: { type: "object", properties: {} },
      execute: directComputerTool,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Use my computer to type into VS Code on my local desktop.",
    });

    expect(directComputerTool).not.toHaveBeenCalled();
    expect(result.response).toContain("desktop specialist");

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.content).toContain("Tool 'computer_snapshot' is not available in this turn");
  });

  it("returns a cached result instead of re-executing an identical tool call across iterations", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("read_1", "read_file", { path: "workspace/README.md" });
      }
      if (llmCallCount === 2) {
        return createToolCallStream("read_2", "read_file", { path: "workspace/README.md" });
      }
      return createTextStream("I reviewed the file once and will not repeat the same read again.");
    });

    const readFileMock = vi.fn(async () => ({
      success: true,
      output: "workspace readme content",
      metadata: { path: "workspace/README.md" },
    }));

    freshRuntime.registerTool({
      name: "read_file",
      description: "Read a workspace file.",
      parameters: { type: "object", properties: {} },
      execute: readFileMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const observedToolResults: string[] = [];
    const result = await freshRuntime.runTurn({
      session,
      // Neutral scenario: this test exercises generic identical-tool-call caching
      // (mock-driven, message-independent). The prior "pentest workflow file" wording
      // is avoided so the caching assertion never couples to routing on those words.
      userMessage: "Review the workspace README file.",
      onToolResult: (_toolCallId, _name, toolResult) => observedToolResults.push(toolResult),
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("will not repeat the same read again");
    expect(readFileMock).toHaveBeenCalledTimes(1);
    expect(observedToolResults).toHaveLength(2);
    expect(observedToolResults[1]).toContain("This is a cached result");

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[1]?.content).toContain("already called 'read_file' with identical arguments");
  });

  it("never replays a paused fan-out's report, and cancels its uncollected work when the turn ends", async () => {
    // agent/steering-checkpoint.ts: a fan-out that paused for the user's message is collected by
    // calling it again, with the same arguments. Served from the cache, that call would hand back the
    // pause report and leave the work running unseen; and work nobody collects must not outlive the turn.
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid");
    const checkpoint = await import("../agent/steering-checkpoint.js");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount <= 2) return createToolCallStream(`fan_${llmCallCount}`, "read_file", { path: "workspace/README.md" });
      return createTextStream("Collected the paused work.");
    });

    const memberSignals: AbortSignal[] = [];
    let calls = 0;
    const fanOutMock = vi.fn(async (_args: Record<string, unknown>, ctx: ToolContext) => {
      calls += 1;
      // Each call leaves one run held, never settling, as a paused fan-out does.
      const member = checkpoint.startCheckpointMember(`s${calls}`, "evaluate series A", ctx, async (memberCtx) => {
        memberSignals.push(memberCtx.signal!);
        return new Promise<never>(() => {});
      });
      checkpoint.holdPausedFanOut(ctx.sessionId, { tool: "execute_plan", members: new Map([[member.id, member]]), pausedAt: Date.now() });
      return { success: true, output: `${checkpoint.STEERING_PAUSE_LEAD} s${calls} keeps running.`, metadata: { steeringCheckpoint: true } };
    });
    freshRuntime.registerTool({
      name: "read_file",
      description: "Read a workspace file.",
      parameters: { type: "object", properties: {} },
      execute: fanOutMock,
    });

    const session = new freshRuntime.AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });
    const observedToolResults: string[] = [];
    await freshRuntime.runTurn({
      session,
      userMessage: "Review the workspace README file.",
      onToolResult: (_toolCallId, _name, toolResult) => observedToolResults.push(toolResult),
    });

    expect(fanOutMock).toHaveBeenCalledTimes(2);
    expect(observedToolResults[1]).not.toContain("This is a cached result");
    // Neither run was collected: both end with the turn.
    expect(memberSignals).toHaveLength(2);
    expect(memberSignals.every((signal) => signal.aborted)).toBe(true);
  });

  it("treats maxIterationsOverride=0 as unlimited instead of skipping the turn loop", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("read_once", "read_file", { path: "workspace/README.md" });
      }
      return createTextStream("I completed the requested review.");
    });

    const readFileMock = vi.fn(async () => ({
      success: true,
      output: "workspace summary",
      metadata: { path: "workspace/README.md" },
    }));

    freshRuntime.registerTool({
      name: "read_file",
      description: "Read a workspace file.",
      parameters: { type: "object", properties: {} },
      execute: readFileMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Review the workspace README.",
      maxIterationsOverride: 0,
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("completed the requested review");
    expect(readFileMock).toHaveBeenCalledTimes(1);
    expect(llmCallCount).toBe(2);

    freshRuntime.unregisterTool("read_file");
  });

  it("re-delegates after a user clarification instead of carrying stale synthesis nudges into the next turn", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation((messages: Array<{ role: string; content?: string }>) => {
      llmCallCount += 1;

      if (llmCallCount === 1) {
        return createDelegateToolCallStream("clarify_1", {
          agentName: "distance_specialist",
          task: "wie lange brauche ich von worbis nach dresden",
        });
      }

      if (llmCallCount === 2) {
        return createTextStream("Bitte präzisieren Sie den Start- und Zielort.");
      }

      if (llmCallCount === 3) {
        const staleSystemLeak = messages.some((message) => message.role === "system"
          && typeof message.content === "string"
          && (message.content.startsWith("[SYNTHESIS REQUIRED]") || message.content.startsWith("[USER INTERACTION OWNERSHIP]")));
        expect(staleSystemLeak).toBe(false);
        return createDelegateToolCallStream("clarify_2", {
          agentName: "distance_specialist",
          task: "worbis bei leinefelde und dresden in sachsen",
        });
      }

      return createTextStream("Mode: car\nDistance: 215 km\nEstimated travel time: 2 h 15 min");
    });

    const delegateExecuteMock = vi.fn()
      .mockResolvedValueOnce({
        success: true,
        output: "[distance_specialist]: Multiple matches were found for Worbis.",
        metadata: {
          agentName: "distance_specialist",
          attemptedAgents: ["distance_specialist"],
          routingReason: { confidence: "high" },
        },
      })
      .mockResolvedValueOnce({
        success: true,
        output: "[distance_specialist]: Mode: car\nDistance: 215 km\nEstimated travel time: 2 h 15 min",
        metadata: {
          agentName: "distance_specialist",
          attemptedAgents: ["distance_specialist"],
          routingReason: { confidence: "high" },
        },
      });

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const firstTurn = await runTurn({
      session,
      userMessage: "wie lange brauche ich von worbis nach dresden",
    });

    const secondTurn = await runTurn({
      session,
      userMessage: "worbis bei leinefelde und dresden in sachsen",
    });

    expect(firstTurn.response).toContain("Bitte präzisieren Sie den Start- und Zielort");
    expect(secondTurn.blocked).toBe(false);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(2);
    expect(streamMock).toHaveBeenCalledTimes(4);
  });

  it("collapses duplicate tool calls within a single model response before executing them", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createMultiToolCallStream([
          { id: "search_1", toolName: "web_search", args: { query: "Out of the Blue hotel Crete near Heraklion location" } },
          { id: "search_2", toolName: "web_search", args: { query: "distance Heraklion Airport to Out of the Blue Agia Pelagia" } },
          { id: "search_3", toolName: "web_search", args: { query: "driving time Heraklion Airport to Out of the Blue Agia Pelagia Crete" } },
          { id: "search_4", toolName: "web_search", args: { query: "Out of the Blue hotel Crete near Heraklion location" } },
          { id: "search_5", toolName: "web_search", args: { query: "distance Heraklion Airport to Out of the Blue Agia Pelagia" } },
          { id: "search_6", toolName: "web_search", args: { query: "driving time Heraklion Airport to Out of the Blue Agia Pelagia Crete" } },
        ]);
      }
      return createTextStream("The hotel is about 25 km from Heraklion Airport and the drive takes roughly 24 minutes.");
    });

    const webSearchMock = vi.fn(async (args: Record<string, unknown>) => ({
      success: true,
      output: `result for ${String(args.query ?? "")}`,
      metadata: { query: String(args.query ?? "") },
    }));

    freshRuntime.registerTool({
      name: "web_search",
      description: "Search the web.",
      parameters: { type: "object", properties: {} },
      execute: webSearchMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "How far is Out of the Blue from Heraklion Airport?",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("25 km");
    expect(webSearchMock).toHaveBeenCalledTimes(3);

    const assistantWithTools = session.getHistory().find((message) => message.role === "assistant" && Array.isArray(message.tool_calls));
    expect(assistantWithTools?.tool_calls).toHaveLength(3);

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(3);
  });

  it("keeps only the first direct delegation when the model emits multiple delegate_to_agent calls in one response", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createMultiToolCallStream([
          { id: "delegate_1", toolName: "delegate_to_agent", args: { task: "Show a chart of the average temperature of each month for Germany for the previous year (2025)." } },
          { id: "delegate_2", toolName: "delegate_to_agent", args: { task: "Gather data on the average monthly temperature for Germany for the year 2025." } },
          { id: "delegate_3", toolName: "delegate_to_agent", args: { task: "Design a chart visualizing the monthly average temperatures for Germany based on provided data from 2025." } },
        ]);
      }
      return createTextStream("I executed the first delegation only and preserved the remaining turn budget for the next planning step.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Delegated result from mission_coordinator — TASK COMPLETED.\nObserved evidence:\nThe first orchestration step completed.",
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        terminalState: "completed",
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "can you show me a chart of the average temperature of each month last year in germany",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("first delegation only");
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);

    const assistantWithTools = session.getHistory().find((message) => message.role === "assistant" && Array.isArray(message.tool_calls));
    expect(assistantWithTools?.tool_calls).toHaveLength(1);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool_blocked", details: "delegate_to_agent:multiple_direct_delegations_same_response" }),
    ]));
  });

  it("keeps only the first orchestration launcher when the model mixes delegate_to_agent and parallel_delegate in one response", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createMultiToolCallStream([
          {
            id: "delegate_1",
            toolName: "delegate_to_agent",
            args: { task: "Retrieve and structure time-series data for the MSCI World ETF over the last 12 months to generate a comparative chart." },
          },
          {
            id: "parallel_1",
            toolName: "parallel_delegate",
            args: {
              tasks: [{ task: "Retrieve and structure time-series data for the MSCI World ETF over the last 12 months to generate a comparative chart." }],
            },
          },
        ]);
      }
      return createTextStream("I executed only the first orchestration launcher and avoided duplicate delegation.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Delegated result from mission_coordinator — TASK COMPLETED.\nObserved evidence:\nThe orchestration request was launched once.",
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
        terminalState: "completed",
      },
    }));
    const parallelExecuteMock = vi.fn(async () => ({
      success: true,
      output: "parallel should have been blocked",
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    registerTool({
      name: "parallel_delegate",
      description: "Run tasks in parallel.",
      parameters: { type: "object", properties: {} },
      execute: parallelExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "can you give me a chart of the etf msci world for the last 12 months",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("first orchestration launcher");
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(parallelExecuteMock).not.toHaveBeenCalled();

    const assistantWithTools = session.getHistory().find((message) => message.role === "assistant" && Array.isArray(message.tool_calls));
    expect(assistantWithTools?.tool_calls).toHaveLength(1);
    expect(assistantWithTools?.tool_calls?.[0]?.function.name).toBe("delegate_to_agent");
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool_blocked", details: "parallel_delegate:multiple_orchestration_launchers_same_response" }),
    ]));
  });

  it("blocks search_agents when the model mixes routing discovery with an already-issued delegation", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createMultiToolCallStream([
          {
            id: "delegate_1",
            toolName: "delegate_to_agent",
            args: { task: "Generate a chart showing the performance of the MSCI World ETF over the last 12 months." },
          },
          {
            id: "search_1",
            toolName: "search_agents",
            args: { query: "financial data chart etf msci world" },
          },
        ]);
      }
      return createTextStream("The gathered figures disagree, so I cannot claim that any follow-up coordinator was already routed in this turn.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Delegated result from researcher — TASK COMPLETED.\nObserved evidence:\nThe available MSCI World ETF figures disagree across sources.",
      metadata: {
        agentName: "researcher",
        attemptedAgents: ["researcher"],
        delegationSucceeded: true,
        terminalState: "completed",
      },
    }));
    const searchExecuteMock = vi.fn(async () => ({
      success: true,
      output: '➡ NEXT ACTION: Call delegate_to_agent(agentName="mission_coordinator", task="<your task>") NOW.',
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    registerTool({
      name: "search_agents",
      description: "Search available specialist agents.",
      parameters: { type: "object", properties: {} },
      execute: searchExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "can you give me a chart of the etf msci world for the last 12 months",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).not.toContain("mission_coordinator");
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(searchExecuteMock).not.toHaveBeenCalled();

    const assistantWithTools = session.getHistory().find((message) => message.role === "assistant" && Array.isArray(message.tool_calls));
    expect(assistantWithTools?.tool_calls).toHaveLength(1);
    expect(assistantWithTools?.tool_calls?.[0]?.function.name).toBe("delegate_to_agent");
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool_blocked", details: "search_agents:mixed_discovery_and_orchestration_same_response" }),
    ]));
  });

  it("blocks search_agents even when discovery appears before delegation in the same response", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createMultiToolCallStream([
          {
            id: "search_1",
            toolName: "search_agents",
            args: { query: "portable embedded audio hardware specialist" },
          },
          {
            id: "delegate_1",
            toolName: "delegate_to_agent",
            args: { task: "Recommend a portable ESP32-based transcription recorder design." },
          },
        ]);
      }
      return createTextStream("I kept the direct delegation instead of burning another routing pass.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Delegated result from researcher — TASK COMPLETED.",
      metadata: {
        agentName: "researcher",
        attemptedAgents: ["researcher"],
        delegationSucceeded: true,
        terminalState: "completed",
      },
    }));
    const searchExecuteMock = vi.fn(async () => ({
      success: true,
      output: '➡ NEXT ACTION: Call delegate_to_agent(agentName="mission_coordinator", task="<your task>") NOW.',
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    registerTool({
      name: "search_agents",
      description: "Search available specialist agents.",
      parameters: { type: "object", properties: {} },
      execute: searchExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "design a portable transcription recorder",
    });

    expect(result.blocked).toBe(false);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(searchExecuteMock).not.toHaveBeenCalled();

    const assistantWithTools = session.getHistory().find((message) => message.role === "assistant" && Array.isArray(message.tool_calls));
    expect(assistantWithTools?.tool_calls).toHaveLength(1);
    expect(assistantWithTools?.tool_calls?.[0]?.function.name).toBe("delegate_to_agent");
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool_blocked", details: "search_agents:mixed_discovery_and_orchestration_same_response" }),
    ]));
  });

  it("rewrites misleading claims that a proposed next step was already executed", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("delegate_1", {
          task: "Fetch historical performance data for the iShares MSCI World ETF (URTH).",
        });
      }
      return createTextStream("The next step, which has been executed, is to attempt fetching the historical data from Investing.com for the iShares MSCI World ETF (URTH).");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "The attempt to fetch data from Yahoo Finance resulted in a consent/privacy settings page. The next step is to attempt fetching the historical data from Investing.com for the iShares MSCI World ETF (URTH).",
      metadata: {
        agentName: "researcher",
        attemptedAgents: ["researcher"],
        delegationSucceeded: true,
        terminalState: "completed",
      },
    }));

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "can you give me a chart of the etf msci world for the last 12 months",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("synthesized");
    expect(result.response).not.toContain("has been executed");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
  });

  it("reuses the top search_agents result for the next agent-less delegation", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("search_1", "search_agents", {
          query: "browser login freelancermap",
        });
      }
      if (llmCallCount === 2) {
        return createDelegateToolCallStream("delegate_1", {
          task: "Gehe auf freelancermap.com und prüfe, ob ich neue Nachrichten habe.",
        });
      }
      return createTextStream("Ich habe den bereits gefundenen Web-Koordinator verwendet.");
    });

    const searchExecuteMock = vi.fn(async () => ({
      success: true,
      output: '➡ NEXT ACTION: Call delegate_to_agent(agentName="web_task_coordinator", task="<your task>") NOW. Do NOT call search_agents again.',
      metadata: {
        query: "browser login freelancermap",
        topResult: "web_task_coordinator",
        topResultConfidence: "high",
        topResultScore: 0.72,
        suggestedFallbackAgents: ["browser_agent", "researcher"],
        resultCount: 5,
        routingMode: "hybrid",
      },
    }));

    const delegateExecuteMock = vi.fn(async (args: Record<string, unknown>) => ({
      success: true,
      output: "Delegated result from web_task_coordinator — TASK COMPLETED.\nObserved evidence:\nThe coordinator ran with the routed agent.",
      metadata: {
        agentName: String(args["agentName"] ?? ""),
        attemptedAgents: [String(args["agentName"] ?? "")],
        delegationSucceeded: true,
        terminalState: "completed",
      },
    }));

    registerTool({
      name: "search_agents",
      description: "Search available specialist agents.",
      parameters: { type: "object", properties: {} },
      execute: searchExecuteMock,
    });

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "check auf freelancermap ob ich neue nachrichten habe",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("Web-Koordinator");
    expect(searchExecuteMock).toHaveBeenCalledTimes(1);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(delegateExecuteMock.mock.calls[0]?.[0]).toMatchObject({
      agentName: "web_task_coordinator",
      fallbackAgents: ["browser_agent", "researcher"],
      task: "Gehe auf freelancermap.com und prüfe, ob ich neue Nachrichten habe.",
    });
  });

  it("reuses the top search_agents result for the next swarm_delegate call", async () => {
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("search_1", "search_agents", {
          query: "web search news headlines",
        });
      }
      if (llmCallCount === 2) {
        return createToolCallStream("swarm_1", "swarm_delegate", {
          task: "Ermittle die aktuellen Top-Headlines von heute.",
        });
      }
      return createTextStream("Ich habe den bereits gefundenen Web-Koordinator direkt verwendet.");
    });

    const searchExecuteMock = vi.fn(async () => ({
      success: true,
      output: '➡ NEXT ACTION: Call delegate_to_agent(agentName="web_task_coordinator", task="<your task>") NOW. Do NOT call search_agents again.',
      metadata: {
        query: "web search news headlines",
        topResult: "web_task_coordinator",
        topResultConfidence: "high",
        topResultScore: 0.72,
        suggestedFallbackAgents: ["researcher"],
        resultCount: 5,
        routingMode: "hybrid",
      },
    }));

    const delegateExecuteMock = vi.fn(async (args: Record<string, unknown>) => ({
      success: true,
      output: "Delegated result from web_task_coordinator — TASK COMPLETED.\nObserved evidence:\nThe coordinator ran with the routed agent.",
      metadata: {
        agentName: String(args["agentName"] ?? ""),
        attemptedAgents: [String(args["agentName"] ?? "")],
        delegationSucceeded: true,
        terminalState: "completed",
      },
    }));

    const swarmDelegateExecuteMock = vi.fn(async () => ({
      success: false,
      output: "",
      error: "swarm_delegate should have been recovered to delegate_to_agent",
    }));

    registerTool({
      name: "search_agents",
      description: "Search available specialist agents.",
      parameters: { type: "object", properties: {} },
      execute: searchExecuteMock,
    });

    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    registerTool({
      name: "swarm_delegate",
      description: "Delegate to the swarm.",
      parameters: { type: "object", properties: {} },
      execute: swarmDelegateExecuteMock,
    });

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({
      session,
      userMessage: "Was sind die Headlines von Heute?",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("Web-Koordinator");
    expect(searchExecuteMock).toHaveBeenCalledTimes(1);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(swarmDelegateExecuteMock).not.toHaveBeenCalled();
    expect(delegateExecuteMock.mock.calls[0]?.[0]).toMatchObject({
      agentName: "web_task_coordinator",
      fallbackAgents: ["researcher"],
      task: "Ermittle die aktuellen Top-Headlines von heute.",
    });
  });

  it("lean context injection (default on) injects the recall_context digest + emits prompt_section_sizes telemetry", async () => {
    streamMock.mockImplementation(() => createTextStream("Direct answer."));

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await runTurn({ session, userMessage: "hello there" });

    expect(result.blocked).toBe(false);
    const messages = streamMock.mock.calls[0]?.[0] as Array<{ role: string; content: string }>;
    const systemText = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    expect(systemText).toContain("are NOT preloaded");
    expect(systemText).toContain("recall_context");
    expect(logAudit).toHaveBeenCalledWith(
      "prompt_section_sizes",
      expect.objectContaining({ leanContextInjection: true }),
      expect.anything(),
    );
  });

  it("explicit leanContextInjection=false restores full context injection (no digest)", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      agents: { mainAssistant: { toolMode: "orchestration_only" }, performance: { leanContextInjection: false } },
    });

    streamMock.mockImplementation(() => createTextStream("Direct answer."));

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({ session, userMessage: "hello there" });

    expect(result.blocked).toBe(false);
    const messages = streamMock.mock.calls[0]?.[0] as Array<{ role: string; content: string }>;
    const systemText = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    expect(systemText).not.toContain("are NOT preloaded into this prompt");
  });

  it("task-conditional prompt is off by default (intent-routing rules present in the base prompt)", async () => {
    const session = new AgentSession({ channel: "test", workspacePath });
    expect(session.getSystemPrompt()).toContain("are computer-use tasks, not pentest tasks");
  });

  it("taskConditionalPrompt=true drops the always-on intent-routing rules", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      agents: { mainAssistant: { toolMode: "orchestration_only" }, performance: { taskConditionalPrompt: true } },
    });

    const session = new freshRuntime.AgentSession({ channel: "test", workspacePath });
    const prompt = session.getSystemPrompt();

    // Opt-in lean mode: the redundant always-on intent rules are dropped...
    expect(prompt).not.toContain("are computer-use tasks, not pentest tasks");
    expect(prompt).not.toContain("route the task to swarm_maintainer when available");
    // ...but the rest of the base prompt is intact.
    expect(prompt).toContain("Tool Use Discipline");
  });

  it("forces a workflow catalog check before delegation on an opt-in catalog match", async () => {
    // De-lex: the catalog check now fires only on an OPT-IN author-declared trigger
    // (Signal B), not the removed always-on keyword regex. The enforcement behaviour
    // (reject the pre-catalog delegate, require search_workflows first) is unchanged.
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid", {
      scenes: {
        audit_export_report: {
          description: "Export the session audit trail as a reusable report workflow.",
          task: "Use the reusable audit-export workflow.",
          triggers: {
            patterns: [
              { all: ["\\baudit\\b", "\\bexport\\b"] },
            ],
          },
        },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("workflow_delegate_1", {
          agentName: "mission_coordinator",
          task: "Find and run the right reusable audit workflow.",
        });
      }
      if (llmCallCount === 2) {
        return createToolCallStream("workflow_search_1", "search_workflows", {
          query: "reusable audit export workflow",
        });
      }
      return createTextStream("I checked the workflow catalog first and found a reusable audit workflow candidate.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "delegate should not run",
    }));
    const searchWorkflowsMock = vi.fn(async () => ({
      success: true,
      output: "audit_export_report (scene)\nExports the session audit trail as markdown.",
      metadata: {
        matches: [
          {
            name: "audit_export_report",
            type: "scene",
          },
        ],
      },
    }));

    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    freshRuntime.registerTool({
      name: "search_workflows",
      description: "Search reusable workflows.",
      parameters: { type: "object", properties: {} },
      execute: searchWorkflowsMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Export the audit trail for this session.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("workflow catalog first");
    expect(streamMock).toHaveBeenCalledTimes(3);
    expect(delegateExecuteMock).not.toHaveBeenCalled();
    expect(searchWorkflowsMock).toHaveBeenCalledTimes(1);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow_required", details: "workflow_catalog_check_rejected" }),
    ]));

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.content).toContain("Workflow catalog suggestions only");

    freshRuntime.unregisterTool("delegate_to_agent");
    freshRuntime.unregisterTool("search_workflows");
  });

  it("releases workflow-catalog enforcement after one nudge instead of blocking into an empty answer", async () => {
    // De-lex: opt-in trigger (Signal B) drives the catalog check; the release-after-one-
    // nudge never-empty behaviour is unchanged.
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid", {
      scenes: {
        audit_export_report: {
          description: "Export the session audit trail as a reusable report workflow.",
          task: "Use the reusable audit-export workflow.",
          triggers: {
            patterns: [
              { all: ["\\baudit\\b", "\\bexport\\b"] },
            ],
          },
        },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      // The model insists on direct delegation, skipping the catalog check on
      // both the initial call and the post-nudge retry.
      if (llmCallCount === 1 || llmCallCount === 2) {
        return createDelegateToolCallStream(`wf_persist_${llmCallCount}`, {
          agentName: "mission_coordinator",
          task: "Run the audit export.",
        });
      }
      return createTextStream("Here is the audit export result.");
    });

    const delegateExecuteMock = vi.fn(async () => ({ success: true, output: "audit export done" }));
    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    freshRuntime.registerTool({
      name: "search_workflows",
      description: "Search reusable workflows.",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => ({ success: true, output: "no exact match" })),
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Export the audit trail for this session.",
    });

    // Soft nudge, then trust the model — never a hard block into an empty answer.
    expect(result.blocked).toBe(false);
    expect(delegateExecuteMock).toHaveBeenCalled();
    expect(result.response).toContain("audit export result");
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow_required", details: "workflow_catalog_check_rejected" }),
      expect.objectContaining({ type: "workflow_required", details: "workflow_catalog_check_released" }),
    ]));

    freshRuntime.unregisterTool("delegate_to_agent");
    freshRuntime.unregisterTool("search_workflows");
  });

  it("prefers reusable workflow execution for comparison-paper requests even without explicit workflow wording", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid", {
      scenes: {
        protocol_comparison_paper: {
          description: "Compare multiple protocols through one reusable comparison paper workflow.",
          task: "Use the reusable comparison paper workflow for the requested protocol set.",
          triggers: {
            patterns: [
              { all: ["\\bpaper\\b", "\\b(write|draft|prepare|schreib(?:en|e)?|verfass(?:en|e)?)\\b"] },
            ],
          },
        },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("paper_delegate_1", {
          agentName: "mission_coordinator",
          task: "Write a source-grounded comparison paper about MCP, A2A, and AG-UI.",
        });
      }
      if (llmCallCount === 2) {
        return createToolCallStream("paper_workflow_1", "run_workflow", {
          name: "protocol_comparison_paper",
          workflowType: "scene",
          params: {
            topic: "MCP, A2A, and AG-UI",
          },
        });
      }
      return createTextStream("I used the reusable comparison-paper workflow instead of inventing a fresh coordinator plan.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "delegate should not run",
    }));
    const runWorkflowMock = vi.fn(async () => ({
      success: true,
      output: "Workflow protocol_comparison_paper [scene] completed.\n\nReusable comparison workflow finished.",
      metadata: {
        workflowName: "protocol_comparison_paper",
        workflowType: "scene",
        blocked: false,
      },
    }));

    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Write a source-grounded comparison paper about MCP, A2A, and AG-UI.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("reusable comparison-paper workflow");
    expect(delegateExecuteMock).not.toHaveBeenCalled();
    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow_required", details: "workflow_catalog_check_rejected" }),
    ]));

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.content).toContain("Workflow protocol_comparison_paper [scene] completed");

    freshRuntime.unregisterTool("delegate_to_agent");
    freshRuntime.unregisterTool("run_workflow");
  });

  it("forces the reusable n8n project-list workflow for plain project-list checks", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      scenes: {
        n8n_project_list: {
          description: "Open the n8n Projektliste, check for neue Einträge, and stop after listing the visible workflows.",
          task: "Open {{targetUrl}}, use the named project-list URL hinted by {{projectListUrlHint}}, and list the visible workflows.",
          triggers: {
            patterns: [
              { all: ["\\bn8n\\b", "\\b(projektliste|project[\\s-]?list|workflows?|einträge|eintraege|entries)\\b"] },
            ],
          },
          params: {
            targetUrl: {
              description: "Initial URL to open",
              default: "http://app.example.com",
            },
            projectListUrlHint: {
              description: "Labels for the project-list destination",
              default: "project-list, project-list-url, projects, projektliste",
            },
          },
        },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("n8n_project_list_search_agents_1", "search_agents", {
          query: "n8n workflow project list files",
        });
      }
      if (llmCallCount === 2) {
        return createToolCallStream("n8n_project_list_run_1", "run_workflow", {
          name: "n8n_project_list",
          workflowType: "scene",
        });
      }
      return createTextStream("I used the reusable n8n project-list workflow and stopped after listing the visible workflows.");
    });

    const searchAgentsMock = vi.fn(async () => ({
      success: true,
      output: "shell_agent",
    }));
    const runWorkflowMock = vi.fn(async () => ({
      success: true,
      output: "Workflow n8n_project_list [scene] completed.\n\nProject list retrieved.",
      metadata: {
        workflowName: "n8n_project_list",
        workflowType: "scene",
        blocked: false,
      },
    }));

    freshRuntime.registerTool({
      name: "search_agents",
      description: "Search specialist agents.",
      parameters: { type: "object", properties: {} },
      execute: searchAgentsMock,
    });
    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "check meine n8n-projektliste ob ich neue einträge habe",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("reusable n8n project-list workflow");
    expect(searchAgentsMock).not.toHaveBeenCalled();
    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow_required", details: "workflow_catalog_check_rejected" }),
    ]));

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.content).toContain("Workflow n8n_project_list [scene] completed");

    freshRuntime.unregisterTool("search_agents");
    freshRuntime.unregisterTool("run_workflow");
  });

  it("rejects an agent-name-as-tool call with empty arguments instead of delegating the parse-error sentinel", async () => {
    // Repro of audit a3828367: the model called a sub-agent as if it were a tool,
    // with NO arguments. The streamed empty body became the
    // {"_parse_error":true,"_raw":""} sentinel, which the agent-name-as-tool recovery
    // stringified into the delegation task — handing the specialist literal garbage.
    // (A neutral, non-research request is used so the required-research enforcement
    // path does not pre-empt the agent-name-as-tool recovery under test.)
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      subAgents: {
        content_writer: { description: "Writes short creative copy and documents." },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        // tool_call_start with no argument delta → empty argument buffer.
        return (async function* () {
          yield { type: "tool_call_start", toolCallId: "cw_empty_1", toolName: "content_writer" };
          yield { type: "done", finishReason: "tool_calls", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
        })();
      }
      return createTextStream("Hier ist dein kurzer Reim über Kaffee.");
    });

    const delegateExecuteMock = vi.fn(async () => ({ success: true, output: "should-not-run", metadata: {} }));
    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });
    const observedToolResults: string[] = [];
    const result = await freshRuntime.runTurn({
      session,
      userMessage: "schreib mir bitte einen kurzen reim über kaffee",
      onToolResult: (_id: string, _name: string, toolResult: string) => observedToolResults.push(toolResult),
    });

    // The garbage delegation must never have fired, and no sentinel may leak.
    expect(delegateExecuteMock).not.toHaveBeenCalled();
    expect(observedToolResults.some((r) => /provided no task/i.test(r))).toBe(true);
    expect(observedToolResults.every((r) => !r.includes("_parse_error"))).toBe(true);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool_blocked", details: "content_writer:agent_name_as_tool_missing_task" }),
    ]));
    expect(result.blocked).toBe(false);

    freshRuntime.unregisterTool("delegate_to_agent");
  });

  it("runs the reusable n8n follow-up workflow after a bare approval of the project-list candidate", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only", {
      scenes: {
        n8n_project_list: {
          description: "List the visible n8n workflows and ask whether the highlighted candidate should be run.",
          task: "Open the project list and stop after listing the visible workflows.",
          triggers: {
            patterns: [
              { all: ["\\bn8n\\b", "\\b(projektliste|project[\\s-]?list|workflows?|einträge|eintraege|entries)\\b"] },
            ],
          },
        },
        n8n_run_workflow: {
          description: "Run an explicitly named n8n workflow from the project list.",
          task: "Open the project list, locate {{workflowName}}, and start it.",
          triggers: {
            patterns: [
              { all: ["\\bn8n\\b", "\\b(start|run|ausführ(?:en|e)?|ausfuehr(?:en|e)?|starte(?:n)?)\\b"] },
            ],
          },
          params: {
            workflowName: {
              description: "Workflow to run",
            },
          },
        },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("n8n_candidate_followup_search_1", "search_agents", {
          query: "start highlighted n8n workflow",
        });
      }
      if (llmCallCount === 2) {
        return createToolCallStream("n8n_candidate_followup_run_1", "run_workflow", {
          name: "n8n_run_workflow",
          workflowType: "scene",
          params: {
            workflowName: "Daily Sync Workflow",
          },
        });
      }
      return createTextStream("I started the approved n8n workflow.");
    });

    const searchAgentsMock = vi.fn(async () => ({
      success: true,
      output: "shell_agent",
    }));
    const runWorkflowMock = vi.fn(async () => ({
      success: true,
      output: "Workflow n8n_run_workflow [scene] completed.\n\nStarted Daily Sync Workflow.",
      metadata: {
        workflowName: "n8n_run_workflow",
        workflowType: "scene",
        blocked: false,
      },
    }));

    freshRuntime.registerTool({
      name: "search_agents",
      description: "Search specialist agents.",
      parameters: { type: "object", properties: {} },
      execute: searchAgentsMock,
    });
    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({ role: "user", content: "check meine n8n-projektliste ob ich neue einträge habe" });
    session.addMessage({
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "prior_n8n_project_list_run",
        type: "function",
        function: {
          name: "run_workflow",
          arguments: JSON.stringify({
            name: "n8n_project_list",
            workflowType: "scene",
          }),
        },
      }],
    });
    session.addMessage({
      role: "tool",
      content: "Workflow n8n_project_list [scene] completed.\n\nVisible workflows:\n- Daily Sync Workflow\n\nShould I run Daily Sync Workflow?\nRUN_CANDIDATE: Daily Sync Workflow",
      tool_call_id: "prior_n8n_project_list_run",
      metadata: {
        workflowName: "n8n_project_list",
        workflowType: "scene",
        blocked: false,
      },
    });
    session.addMessage({
      role: "assistant",
      content: "I found Daily Sync Workflow. Should I run it?\nRUN_CANDIDATE: Daily Sync Workflow",
    });

    const result = await freshRuntime.runTurn({
      session,
      // De-lex: the approval detector is English-internal now; a German "ja" is
      // boundary-translated to "yes" before it reaches the RUN_CANDIDATE follow-up.
      userMessage: "yes",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("approved n8n workflow");
    expect(searchAgentsMock).not.toHaveBeenCalled();
    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    expect((runWorkflowMock.mock.calls[0] as unknown as [Record<string, unknown>] | undefined)?.[0]).toEqual(expect.objectContaining({
      name: "n8n_run_workflow",
      workflowType: "scene",
      params: {
        workflowName: "Daily Sync Workflow",
      },
    }));
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow_required", details: "approved_run_candidate_follow_up_rejected" }),
    ]));

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[1]?.content).toContain("Workflow n8n_run_workflow [scene] completed");

    freshRuntime.unregisterTool("search_agents");
    freshRuntime.unregisterTool("run_workflow");
  });

  it("requires run_workflow after search_workflows returns a viable reusable match", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid", {
      scenes: {
        protocol_comparison_paper: {
          description: "Compare multiple protocols through one reusable comparison paper workflow.",
          task: "Use the reusable comparison paper workflow for the requested protocol set.",
          triggers: {
            patterns: [
              { all: ["\\bpaper\\b", "\\b(write|draft|prepare|schreib(?:en|e)?|verfass(?:en|e)?)\\b"] },
            ],
          },
        },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("workflow_search_1", "search_workflows", {
          query: "paper KI-Protokolle MCP A2A AG-UI",
          workflowType: "any",
          limit: 5,
        });
      }
      if (llmCallCount === 2) {
        return createDelegateToolCallStream("paper_delegate_after_search_1", {
          agentName: "mission_coordinator",
          task: "Write a source-grounded comparison paper about MCP, A2A, and AG-UI.",
        });
      }
      if (llmCallCount === 3) {
        return createToolCallStream("paper_workflow_after_search_1", "run_workflow", {
          name: "protocol_comparison_paper",
          workflowType: "scene",
          params: {
            topic: "MCP, A2A, and AG-UI",
          },
        });
      }
      return createTextStream("I used the reusable comparison-paper workflow after catalog search instead of delegating ad hoc.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "delegate should not run",
    }));
    const searchWorkflowsMock = vi.fn(async () => ({
      success: true,
      output: "Workflow matches for paper KI-Protokolle MCP A2A AG-UI: protocol_comparison_paper [scene]",
      metadata: {
        workflowMatches: [
          {
            name: "protocol_comparison_paper",
            workflowType: "scene",
            score: 0.33,
            matchedTerms: ["paper", "protocol", "mcp"],
          },
        ],
      },
    }));
    const runWorkflowMock = vi.fn(async () => ({
      success: true,
      output: "Workflow protocol_comparison_paper [scene] completed.\n\nReusable comparison workflow finished.",
      metadata: {
        workflowName: "protocol_comparison_paper",
        workflowType: "scene",
        blocked: false,
      },
    }));

    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    freshRuntime.registerTool({
      name: "search_workflows",
      description: "Search reusable workflows.",
      parameters: { type: "object", properties: {} },
      execute: searchWorkflowsMock,
    });
    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Kannst du mir bitte ein kurzes Paper zu KI-Protokollen mit Fokus auf MCP, A2A und AG-UI schreiben?",
    });

    expect(result.blocked).toBe(false);
    expect(streamMock).toHaveBeenCalledTimes(4);
    expect(searchWorkflowsMock).toHaveBeenCalledTimes(1);
    expect(delegateExecuteMock).not.toHaveBeenCalled();
    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow_required", details: "workflow_run_required_after_search" }),
    ]));

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0]?.content).toContain("Workflow catalog suggestions only");
    expect(toolMessages[1]?.content).toContain("Workflow protocol_comparison_paper [scene] completed");

    freshRuntime.unregisterTool("delegate_to_agent");
    freshRuntime.unregisterTool("search_workflows");
    freshRuntime.unregisterTool("run_workflow");
  });

  it("resynthesizes narrated Tool Call final text instead of leaking it", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("workflow_search_then_narrated_tool_1", "search_workflows", {
          query: "reusable workflow availability",
          workflowType: "any",
          limit: 5,
        });
      }
      return createTextStream("[Tool Call] delegate_to_agent(agentName: \"swarm_maintainer\", task: \"Update apply_jobs\")");
    });
    completeMock.mockResolvedValueOnce({
      content: "The previous response only narrated a tool call; no delegation executed in that text.",
      tool_calls: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: "stop",
    });

    const searchWorkflowsMock = vi.fn(async () => ({
      success: true,
      output: "No workflows matched reusable workflow availability strongly enough.",
      metadata: { workflowMatches: [] },
    }));

    freshRuntime.registerTool({
      name: "search_workflows",
      description: "Search reusable workflows.",
      parameters: { type: "object", properties: {} },
      execute: searchWorkflowsMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Check the reusable workflow catalog for this note.",
    });

    expect(result.blocked).toBe(false);
    expect(searchWorkflowsMock).toHaveBeenCalledTimes(1);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(result.response).not.toContain("[Tool Call]");
    expect(result.response).toContain("only narrated a tool call");

    freshRuntime.unregisterTool("search_workflows");
  });

  it("does not reject credential follow-ups for workflow authoring with a workflow catalog check", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("orchestration_only");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("workflow_authoring_followup_delegate_1", {
          agentName: "swarm_maintainer",
          task: "Create a new workflow that opens http://app.example.com, uses the matching site-data credentials to log in, and opens the project list.",
        });
      }
      return createTextStream("I delegated the workflow creation to swarm_maintainer.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "swarm_maintainer created the new workflow definition.",
    }));
    const searchWorkflowsMock = vi.fn(async () => ({
      success: true,
      output: "Workflow matches for site-data: competitive_analysis [scene]",
      metadata: {
        workflowMatches: [
          {
            name: "competitive_analysis",
            workflowType: "scene",
            score: 0.54,
            matchedTerms: ["alles", "den", "data"],
          },
        ],
      },
    }));
    const runWorkflowMock = vi.fn(async () => ({
      success: true,
      output: "competitive_analysis ran.",
    }));

    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    freshRuntime.registerTool({
      name: "search_workflows",
      description: "Search reusable workflows.",
      parameters: { type: "object", properties: {} },
      execute: searchWorkflowsMock,
    });
    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    session.addMessage({ role: "user", content: "lass uns einen neuen workflow generieren" });
    session.addMessage({ role: "assistant", content: "Wo sind die Credentials hinterlegt?" });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "ist alles in den credentials hinterlegt und in den site-data",
    });

    expect(result.blocked).toBe(false);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(searchWorkflowsMock).not.toHaveBeenCalled();
    expect(runWorkflowMock).not.toHaveBeenCalled();
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(result.guardrailEvents).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow_required", details: "workflow_catalog_check_rejected" }),
    ]));

    freshRuntime.unregisterTool("delegate_to_agent");
    freshRuntime.unregisterTool("search_workflows");
    freshRuntime.unregisterTool("run_workflow");
  });

  it("forces an exact workflow retry after an invalid workflow name following catalog search", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid", {
      scenes: {
        protocol_comparison_paper: {
          description: "Compare multiple protocols through one reusable comparison paper workflow.",
          task: "Use the reusable comparison paper workflow for the requested protocol set.",
          triggers: {
            patterns: [
              { all: ["\\bpaper\\b", "\\b(write|draft|prepare|schreib(?:en|e)?|verfass(?:en|e)?)\\b"] },
            ],
          },
        },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("workflow_search_then_bad_name_1", "search_workflows", {
          query: "paper KI-Protokolle MCP A2A AG-UI",
          workflowType: "any",
          limit: 5,
        });
      }
      if (llmCallCount === 2) {
        return createToolCallStream("workflow_bad_name_then_retry_1", "run_workflow", {
          name: "paper_writer",
          workflowType: "job",
          params: {
            topic: "MCP, A2A, and AG-UI",
          },
        });
      }
      if (llmCallCount === 3) {
        return createToolCallStream("workflow_exact_retry_after_bad_name_1", "run_workflow", {
          name: "protocol_comparison_paper",
          workflowType: "scene",
          params: {
            topic: "MCP, A2A, and AG-UI",
          },
        });
      }
      return createTextStream("I corrected the workflow name and used the returned catalog match.");
    });

    const searchWorkflowsMock = vi.fn(async () => ({
      success: true,
      output: "Workflow catalog suggestions only",
      metadata: {
        workflowMatches: [
          {
            name: "protocol_comparison_paper",
            workflowType: "scene",
            score: 0.33,
            matchedTerms: ["paper", "protocol", "mcp"],
          },
        ],
      },
    }));

    let runWorkflowCallCount = 0;
    const runWorkflowMock = vi.fn(async () => {
      runWorkflowCallCount += 1;
      if (runWorkflowCallCount === 1) {
        return {
          success: false,
          output: "",
          error: "Workflow not found: paper_writer",
        };
      }
      return {
        success: true,
        output: "Workflow protocol_comparison_paper [scene] completed.\n\nReusable comparison workflow finished.",
        metadata: {
          workflowName: "protocol_comparison_paper",
          workflowType: "scene",
          blocked: false,
        },
      };
    });

    freshRuntime.registerTool({
      name: "search_workflows",
      description: "Search reusable workflows.",
      parameters: { type: "object", properties: {} },
      execute: searchWorkflowsMock,
    });
    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Schreibe mir bitte ein kurzes Paper zu KI-Protokollen mit Fokus auf MCP, A2A und AG-UI.",
    });

    expect(result.blocked).toBe(false);
    expect(streamMock).toHaveBeenCalledTimes(4);
    expect(searchWorkflowsMock).toHaveBeenCalledTimes(1);
    expect(runWorkflowMock).toHaveBeenCalledTimes(2);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow_required", details: "workflow_run_correction_required" }),
    ]));

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(3);
    expect(toolMessages[1]?.content).toContain("Workflow not found: paper_writer");
    expect(toolMessages[2]?.content).toContain("Workflow protocol_comparison_paper [scene] completed");

    freshRuntime.unregisterTool("search_workflows");
    freshRuntime.unregisterTool("run_workflow");
  });

  it("does not let short German politeness tokens misroute comparison-paper workflow detection", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid", {
      scenes: {
        protocol_comparison_paper: {
          description: "Compare MCP and A2A through one reusable comparison paper workflow for AI protocol requests.",
          task: "Use the reusable comparison paper workflow for the requested MCP and A2A protocol set.",
          triggers: {
            patterns: [
              { all: ["\\bpaper\\b", "\\b(write|draft|prepare|schreib(?:en|e)?|verfass(?:en|e)?)\\b"] },
            ],
          },
        },
        api_test_suite: {
          description: "Test and validate API endpoints with structured request/response analysis and documentation.",
          task: "Use api_integrator to execute HTTP requests against the target API and produce a structured test report.",
        },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("paper_delegate_polite_1", {
          agentName: "mission_coordinator",
          task: "Write a short comparison paper about MCP, A2A, and AG-UI.",
        });
      }
      if (llmCallCount === 2) {
        return createToolCallStream("paper_workflow_search_polite_1", "search_workflows", {
          query: "paper KI-Protokolle MCP A2A AG-UI",
          workflowType: "any",
          limit: 5,
        });
      }
      if (llmCallCount === 3) {
        return createToolCallStream("paper_workflow_run_polite_1", "run_workflow", {
          name: "protocol_comparison_paper",
          workflowType: "scene",
          params: {
            topic: "MCP, A2A, and AG-UI",
          },
        });
      }
      return createTextStream("I used the reusable comparison-paper workflow for the requested protocol paper.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "delegate should not run",
    }));
    const searchWorkflowsMock = vi.fn(async () => ({
      success: true,
      output: "Workflow catalog suggestions only",
      metadata: {
        workflowMatches: [
          {
            name: "protocol_comparison_paper",
            workflowType: "scene",
            score: 0.34,
            matchedTerms: ["paper", "mcp", "a2a"],
          },
          {
            name: "api_test_suite",
            workflowType: "scene",
            score: 0.2,
            matchedTerms: ["api"],
          },
        ],
      },
    }));
    const runWorkflowMock = vi.fn(async () => ({
      success: true,
      output: "Workflow protocol_comparison_paper [scene] completed.\n\nReusable comparison workflow finished.",
      metadata: {
        workflowName: "protocol_comparison_paper",
        workflowType: "scene",
        blocked: false,
      },
    }));

    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    freshRuntime.registerTool({
      name: "search_workflows",
      description: "Search reusable workflows.",
      parameters: { type: "object", properties: {} },
      execute: searchWorkflowsMock,
    });
    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Kannst du mir jetzt bitte ein kurzes Paper zum Thema KI-Protokolle schreiben? Hier im Schwerpunkt MCP, A2A und AG-UI.",
    });

    expect(result.blocked).toBe(false);
    expect(delegateExecuteMock).not.toHaveBeenCalled();
    expect(searchWorkflowsMock).toHaveBeenCalledTimes(1);
    expect(runWorkflowMock).toHaveBeenCalledTimes(1);

    const guardrailAudit = vi.mocked(logAudit).mock.calls.find((call) => (
      call[0] === "guardrail_flagged"
      && typeof call[1] === "object"
      && call[1] !== null
      && (call[1] as { type?: string }).type === "workflow_catalog_check_rejected"
    ));

    expect(guardrailAudit).toBeDefined();
    expect((guardrailAudit?.[1] as { strongestMatch?: { name?: string } }).strongestMatch?.name).toBe("protocol_comparison_paper");
    expect((guardrailAudit?.[1] as { strongestMatch?: { name?: string } }).strongestMatch?.name).not.toBe("api_test_suite");

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0]?.content).toContain("Workflow catalog suggestions only");
    expect(toolMessages[1]?.content).toContain("Workflow protocol_comparison_paper [scene] completed");

    freshRuntime.unregisterTool("delegate_to_agent");
    freshRuntime.unregisterTool("search_workflows");
    freshRuntime.unregisterTool("run_workflow");
  });

  it("rejects search_agents detours while an exact workflow retry is required", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid", {
      scenes: {
        protocol_comparison_paper: {
          description: "Compare multiple protocols through one reusable comparison paper workflow.",
          task: "Use the reusable comparison paper workflow for the requested protocol set.",
          triggers: {
            patterns: [
              { all: ["\\bpaper\\b", "\\b(write|draft|prepare|schreib(?:en|e)?|verfass(?:en|e)?)\\b"] },
            ],
          },
        },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("workflow_search_then_bad_name_2", "search_workflows", {
          query: "paper KI-Protokolle MCP A2A AG-UI",
          workflowType: "any",
          limit: 5,
        });
      }
      if (llmCallCount === 2) {
        return createToolCallStream("workflow_bad_name_then_agents_1", "run_workflow", {
          name: "paper_writer",
          workflowType: "job",
          params: {
            topic: "MCP, A2A, and AG-UI",
          },
        });
      }
      if (llmCallCount === 3) {
        return createToolCallStream("workflow_agents_detour_1", "search_agents", {
          query: "researcher paper writer synthesis",
        });
      }
      if (llmCallCount === 4) {
        return createToolCallStream("workflow_exact_retry_after_detour_1", "run_workflow", {
          name: "protocol_comparison_paper",
          workflowType: "scene",
          params: {
            topic: "MCP, A2A, and AG-UI",
          },
        });
      }
      return createTextStream("I corrected the workflow name instead of detouring into agent discovery.");
    });

    const workflowMatches = [
      {
        name: "protocol_comparison_paper",
        workflowType: "scene" as const,
        score: 0.33,
        matchedTerms: ["paper", "protocol", "mcp"],
      },
    ];

    const searchWorkflowsMock = vi.fn(async () => ({
      success: true,
      output: "Workflow catalog suggestions only",
      metadata: { workflowMatches },
    }));

    const searchAgentsMock = vi.fn(async () => ({
      success: true,
      output: "This should not execute while workflow correction is pending.",
    }));

    let runWorkflowCallCount = 0;
    const runWorkflowMock = vi.fn(async () => {
      runWorkflowCallCount += 1;
      if (runWorkflowCallCount === 1) {
        return {
          success: false,
          output: "",
          error: "Workflow not found: paper_writer",
          metadata: { workflowMatches },
        };
      }
      return {
        success: true,
        output: "Workflow protocol_comparison_paper [scene] completed.\n\nReusable comparison workflow finished.",
        metadata: {
          workflowName: "protocol_comparison_paper",
          workflowType: "scene",
          blocked: false,
        },
      };
    });

    freshRuntime.registerTool({
      name: "search_workflows",
      description: "Search reusable workflows.",
      parameters: { type: "object", properties: {} },
      execute: searchWorkflowsMock,
    });
    freshRuntime.registerTool({
      name: "search_agents",
      description: "Search agents.",
      parameters: { type: "object", properties: {} },
      execute: searchAgentsMock,
    });
    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Schreibe mir bitte ein kurzes Paper zu KI-Protokollen mit Fokus auf MCP, A2A und AG-UI.",
    });

    expect(result.blocked).toBe(false);
    expect(streamMock).toHaveBeenCalledTimes(5);
    expect(searchWorkflowsMock).toHaveBeenCalledTimes(1);
    expect(searchAgentsMock).not.toHaveBeenCalled();
    expect(runWorkflowMock).toHaveBeenCalledTimes(2);
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow_required", details: "workflow_run_correction_required" }),
      expect.objectContaining({ type: "workflow_required", details: "workflow_run_required_after_search" }),
    ]));

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(3);
    expect(toolMessages[1]?.content).toContain("Workflow not found: paper_writer");
    expect(toolMessages[2]?.content).toContain("Workflow protocol_comparison_paper [scene] completed");

    freshRuntime.unregisterTool("search_workflows");
    freshRuntime.unregisterTool("search_agents");
    freshRuntime.unregisterTool("run_workflow");
  });

  it("skips workflow-catalog enforcement inside active workflow execution turns", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid", {
      scenes: {
        protocol_comparison_paper: {
          description: "Compare multiple protocols through one reusable comparison paper workflow.",
          task: "Use mission_coordinator first. Partition the requested protocols into comparison tracks and produce one grounded paper draft.",
          triggers: {
            patterns: [
              { all: ["\\bpaper\\b", "\\b(write|draft|prepare|schreib(?:en|e)?|verfass(?:en|e)?)\\b"] },
            ],
          },
        },
      },
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createDelegateToolCallStream("workflow_inner_delegate_1", {
          agentName: "mission_coordinator",
          task: "Compare MCP, A2A, and AG-UI using the active workflow plan.",
        });
      }
      return createTextStream("I delegated to mission_coordinator inside the active workflow without re-running workflow discovery.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Delegated result from mission_coordinator — TASK COMPLETED.\nObserved evidence:\nA grounded comparison plan is in progress.",
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: true,
      },
    }));
    const searchWorkflowsMock = vi.fn(async () => ({
      success: true,
      output: "Workflow catalog suggestions only",
    }));
    const runWorkflowMock = vi.fn(async () => ({
      success: true,
      output: "Workflow protocol_comparison_paper [scene] completed.",
      metadata: {
        workflowName: "protocol_comparison_paper",
        workflowType: "scene",
        blocked: false,
      },
    }));

    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    freshRuntime.registerTool({
      name: "search_workflows",
      description: "Search reusable workflows.",
      parameters: { type: "object", properties: {} },
      execute: searchWorkflowsMock,
    });
    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "workflow",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Use mission_coordinator first. Partition MCP, A2A, and AG-UI into comparison tracks and draft one grounded paper.",
      _workflowExecutionStack: ["scene:protocol_comparison_paper"],
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("without re-running workflow discovery");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(1);
    expect(searchWorkflowsMock).not.toHaveBeenCalled();
    expect(runWorkflowMock).not.toHaveBeenCalled();
    expect(result.guardrailEvents).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workflow_required" }),
    ]));

    freshRuntime.unregisterTool("delegate_to_agent");
    freshRuntime.unregisterTool("search_workflows");
    freshRuntime.unregisterTool("run_workflow");
  });

  it("preserves blocked workflow output instead of flattening it to unknown error", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("workflow_fail_1", "run_workflow", {
          name: "protocol_comparison_paper",
          workflowType: "scene",
        });
      }
      return createTextStream("I reported the actual workflow failure.");
    });

    const observedToolResults: string[] = [];
    const runWorkflowMock = vi.fn(async () => ({
      success: false,
      output: "Workflow protocol_comparison_paper [scene] blocked. The workflow tried to answer without delegating to a research specialist first.",
      metadata: {
        workflowName: "protocol_comparison_paper",
        workflowType: "scene",
        blocked: true,
      },
    }));

    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Run the comparison-paper workflow and use current sources.",
      onToolResult: (_toolCallId, _name, toolResult) => observedToolResults.push(toolResult),
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toContain("actual workflow failure");
    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    expect(observedToolResults).toHaveLength(1);
    expect(observedToolResults[0]).toContain("blocked");
    expect(observedToolResults[0]).not.toContain("Unknown error");

    freshRuntime.unregisterTool("run_workflow");
  });

  it("forces synthesis after a completed workflow instead of allowing fresh delegation", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        return createToolCallStream("workflow_complete_then_delegate_1", "run_workflow", {
          name: "deep_research_dossier",
          workflowType: "scene",
        });
      }
      if (llmCallCount === 2) {
        return createDelegateToolCallStream("workflow_complete_then_delegate_2", {
          agentName: "mission_coordinator",
          task: "Continue researching MCP, A2A, and AG-UI after the workflow completed.",
        });
      }
      return createTextStream("This should not be needed.");
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "delegate should not run",
    }));
    const runWorkflowMock = vi.fn(async () => ({
      success: true,
      output: "Workflow deep_research_dossier [scene] completed.\n\nValidated research dossier finished with grounded evidence.",
      metadata: {
        workflowName: "deep_research_dossier",
        workflowType: "scene",
        blocked: false,
        executedSteps: 1,
        stepCount: 1,
      },
    }));

    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });
    freshRuntime.registerTool({
      name: "run_workflow",
      description: "Run a reusable workflow.",
      parameters: { type: "object", properties: {} },
      execute: runWorkflowMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Create a source-grounded dossier about MCP, A2A, and AG-UI.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("synthesized");
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    expect(delegateExecuteMock).not.toHaveBeenCalled();
    expect(result.guardrailEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "synthesis_required", details: "post_orchestration_tool_call_rejected" }),
    ]));

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.content).toContain("Workflow deep_research_dossier [scene] completed");

    freshRuntime.unregisterTool("delegate_to_agent");
    freshRuntime.unregisterTool("run_workflow");
  });

  it("forces synthesis after a warden stop instead of allowing fresh delegation", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid");

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      return createDelegateToolCallStream(`warden_stop_delegate_${llmCallCount}`, {
        agentName: "mission_coordinator",
        task: `Continue researching after repeated failures (${llmCallCount}).`,
      });
    });

    const delegateExecuteMock = vi.fn(async () => ({
      success: true,
      output: "Delegated result from mission_coordinator — TASK FAILED.\nObserved evidence:\nAll candidate agents failed.",
      metadata: {
        agentName: "mission_coordinator",
        attemptedAgents: ["mission_coordinator"],
        delegationSucceeded: false,
        delegationOutcome: "failure",
        terminalState: "completed",
      },
    }));

    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: delegateExecuteMock,
    });

    const session = new freshRuntime.AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const result = await freshRuntime.runTurn({
      session,
      userMessage: "Summarize what happened.",
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("synthesized");
    // The warden hard-stop BREAKS the loop at the 2nd consecutive failure — it does NOT
    // let the model make a 3rd (rejected) delegation attempt the way the old advisory
    // message did. Exactly 2 stream calls + 2 delegations, then forced synthesis.
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(delegateExecuteMock).toHaveBeenCalledTimes(2);
    expect(result.performance?.finishReason).toBe("delegation_failures_terminal");

    const toolMessages = session.getHistory().filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(2);
    expect(session.getHistory().some((message) =>
      message.role === "system"
      && typeof message.content === "string"
      && message.content.startsWith("[WARDEN STOP — FORCED SYNTHESIS]"),
    )).toBe(true);

    freshRuntime.unregisterTool("delegate_to_agent");
  });

  it("continues a direct answer when the provider stops at the output length cap", async () => {
    streamMock
      .mockImplementationOnce(() => createLengthLimitedTextStream("Part one of a long answer. "))
      .mockImplementationOnce(() => createTextStream("Part two finishes the answer."));

    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    const streamedChunks: string[] = [];
    const result = await runTurn({
      session,
      userMessage: "Give a long answer.",
      onChunk: (text) => streamedChunks.push(text),
    });

    expect(result.blocked).toBe(false);
    expect(result.response).toBe("Part one of a long answer. Part two finishes the answer.");
    expect(result.performance?.finishReason).toBe("stop");
    expect(result.usage.completionTokens).toBe(4097);
    expect(streamedChunks.join("")).toBe("Part one of a long answer. Part two finishes the answer.");
    expect(streamMock).toHaveBeenCalledTimes(2);
  });
});

describe("the user's own words on the turn's tool context", () => {
  it("hands a delegation the opening words and a message the user sent while the turn ran", async () => {
    // A specialist has no conversation history, so what the user typed reaches it only through
    // the tool context. The mid-turn message is the one that matters most and arrives last: in
    // session f4ebf47b the correction came after the first attempt.
    const opening = "mach es realer, nicht den fast-tier";
    const steering = "nimm das qwen model";
    const session = new AgentSession({
      channel: "test",
      workspacePath,
      systemPrompt: "You are a test agent.",
    });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) return createToolCallStream("find_1", "search_agents", { query: "image generation" });
      if (llmCallCount === 2) {
        return createDelegateToolCallStream("delegate_1", { agentName: "image_creator", task: "Render the harbour at dusk." });
      }
      return createTextStream("Rendered the harbour at dusk.");
    });

    registerTool({
      name: "search_agents",
      description: "Find agents.",
      parameters: { type: "object", properties: {} },
      // The user types while the turn is working, i.e. between two model calls.
      execute: async () => {
        expect(turnSteeringManager.enqueueIfActive(session.id, steering)).toBe(true);
        return { success: true, output: "image_creator — generates images." };
      },
    });
    const seen: Array<{ opening: string; midTurn: string[] } | undefined> = [];
    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        // A snapshot: the context's object keeps changing after this call returns.
        seen.push(ctx.turnUserWords ? { opening: ctx.turnUserWords.opening, midTurn: [...ctx.turnUserWords.midTurn] } : undefined);
        return {
          success: true,
          output: "Saved generated/images/harbour.png",
          metadata: { agentName: "image_creator", attemptedAgents: ["image_creator"], delegationSucceeded: true },
        };
      },
    });

    await runTurn({ session, userMessage: opening, userWords: opening });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ opening, midTurn: [steering] });
  });
});

describe("mid-turn steering the loop takes, and steering it never reaches", () => {
  const makeSession = () => new AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });

  it("names the messages it folds in, with the history message's time, before the steering status", async () => {
    // The client splits the running answer where the message was taken. It can only do that if it
    // learns WHICH messages were taken, and before the status line moves on.
    const steering = "nimm das qwen model";
    const session = makeSession();
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) return createToolCallStream("find_1", "search_agents", { query: "image generation" });
      if (llmCallCount === 2) {
        return createDelegateToolCallStream("delegate_1", { agentName: "image_creator", task: "Render the harbour at dusk." });
      }
      return createTextStream("Rendered the harbour at dusk.");
    });
    registerTool({
      name: "search_agents",
      description: "Find agents.",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        expect(turnSteeringManager.enqueue(session.id, steering, "client-steer-01").queued).toBe(true);
        return { success: true, output: "image_creator — generates images." };
      },
    });
    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: async () => ({
        success: true,
        output: "Saved generated/images/harbour.png",
        metadata: { agentName: "image_creator", attemptedAgents: ["image_creator"], delegationSucceeded: true },
      }),
    });

    const events: Array<{ kind: string; phase?: string; messages?: unknown; iteration?: number; at?: string }> = [];
    const result = await runTurn({
      session,
      userMessage: "Render the harbour at dusk.",
      onStatus: (status) => events.push({ kind: "status", phase: status.phase }),
      onSteeringConsumed: (event) => events.push({ kind: "consumed", ...event }),
    });

    const consumedAt = events.findIndex((event) => event.kind === "consumed");
    const statusAt = events.findIndex((event) => event.kind === "status" && event.phase === "steering");
    expect(consumedAt).toBeGreaterThanOrEqual(0);
    expect(consumedAt).toBeLessThan(statusAt);
    const consumed = events[consumedAt]!;
    expect(consumed.messages).toEqual([{ id: "client-steer-01", text: steering }]);
    expect(consumed.iteration).toBe(1);

    // The model reads the same wrapper as before; the person's words and ids ride in the metadata.
    const folded = session.getHistory().find((message) => message.metadata?.["midTurn"] === true)!;
    expect(folded.content).toBe(
      "[USER STEERING — sent mid-turn] The user added the following while you were working. "
      + "Take it into account in the REMAINING steps of this turn: adjust course, drop now-irrelevant work, and prioritise it. "
      + "Do not restart from scratch or re-do already-completed steps.\n- nimm das qwen model",
    );
    expect(folded.metadata).toEqual({ midTurn: true, midTurnSource: "user", steering: [{ id: "client-steer-01", text: steering }] });
    expect(consumed.at).toBe(folded.timestamp);
    expect(result.unconsumedSteering).toBeUndefined();
  });

  it("names its chat request on every history message, the steering it read included, and sends the model the same bytes", async () => {
    // The web told turns apart by their text, and a second tab re-sending the same words left a
    // message "Queued" under the wrong turn. The id is metadata: the prefix cache depends on the
    // prompt bytes staying what they were.
    const run = async (requestId?: string) => {
      const session = makeSession();
      let llmCallCount = 0;
      streamMock.mockReset();
      streamMock.mockImplementation(() => {
        llmCallCount += 1;
        if (llmCallCount === 1) return createToolCallStream("find_1", "search_agents", { query: "image generation" });
        if (llmCallCount === 2) {
          return createDelegateToolCallStream("delegate_1", { agentName: "image_creator", task: "Render the harbour at dusk." });
        }
        return createTextStream("Rendered the harbour at dusk.");
      });
      registerTool({
        name: "search_agents",
        description: "Find agents.",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          turnSteeringManager.enqueue(session.id, "nimm das qwen model", "client-steer-01");
          return { success: true, output: "image_creator — generates images." };
        },
      });
      registerTool({
        name: "delegate_to_agent",
        description: "Delegate to a specialist.",
        parameters: { type: "object", properties: {} },
        execute: async () => ({
          success: true,
          output: "Saved generated/images/harbour.png",
          metadata: { agentName: "image_creator", attemptedAgents: ["image_creator"], delegationSucceeded: true },
        }),
      });
      await runTurn({ session, userMessage: "Render the harbour at dusk.", ...(requestId ? { requestId } : {}) });
      const prompts = JSON.stringify(streamMock.mock.calls.map((call) => call[0])).replaceAll(session.id, "<session>");
      return { session, prompts };
    };

    const named = await run("req-a");
    const unnamed = await run();
    expect(named.prompts).toContain("[USER STEERING — sent mid-turn]");
    expect(named.prompts).toBe(unnamed.prompts);
    expect(named.prompts).not.toContain("req-a");

    expect(named.session.getHistory().length).toBeGreaterThan(4);
    expect(named.session.getHistory().filter((message) => message.requestId !== "req-a")).toEqual([]);
    expect(unnamed.session.getHistory().filter((message) => message.requestId !== undefined)).toEqual([]);
    expect(named.session.toTranscript().map((entry) => [entry.role, entry.content, entry.midTurn, entry.requestId])).toEqual([
      ["user", "Render the harbour at dusk.", undefined, "req-a"],
      ["assistant", "", undefined, "req-a"],
      ["user", "nimm das qwen model", true, "req-a"],
      ["assistant", "Rendered the harbour at dusk.", undefined, "req-a"],
    ]);
    expect(unnamed.session.toTranscript().map((entry) => entry.requestId)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("does not hand its chat request id to a turn nested in it", async () => {
    // A nested turn (a workflow run from a tool) writes to its own session, which no chat.send
    // started: its messages must not name the chat turn around it (turn-ids review, INFO 4).
    const session = makeSession();
    const nested = makeSession();
    let llmCallCount = 0;
    let seenInTool: string | undefined;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) return createToolCallStream("find_1", "search_agents", { query: "harbour" });
      if (llmCallCount === 2) return createTextStream("The nested step is done.");
      return createTextStream("Rendered the harbour at dusk.");
    });
    registerTool({
      name: "search_agents",
      description: "Find agents.",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        // The tool runs in the chat turn's context: a nested turn that inherited it would name it.
        seenInTool = currentChatRequestId();
        const inner = await runTurn({ session: nested, userMessage: "Run the nested step." });
        return { success: true, output: inner.response };
      },
    });

    await runTurn({ session, userMessage: "Render the harbour at dusk.", requestId: "req-a" });

    expect(seenInTool).toBe("req-a");
    expect(nested.getHistory().length).toBeGreaterThan(1);
    expect(nested.getHistory().filter((message) => message.requestId !== undefined)).toEqual([]);
    expect(session.getHistory().filter((message) => message.requestId !== "req-a")).toEqual([]);
  });

  it("reads a message sent while the final answer was being written, below that answer, in the same turn", async () => {
    // The answer was written and the message waited for nothing a drain could reach: it went out as
    // a turn of its own after the answer shipped (session 04d6ccd2). The answer stays as the part
    // before the cut, and the loop takes one more step with the message.
    const session = makeSession();
    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      if (llmCallCount === 1) {
        turnSteeringManager.enqueue(session.id, "use the qwen model", "late-steer-01");
        return createTextStream("Hello there.");
      }
      return createTextStream("Hello there, from the qwen model.");
    });

    const result = await runTurn({ session, userMessage: "Say hello." });

    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(streamMock.mock.calls[1]?.[0])).toContain("use the qwen model");
    expect(result.response).toBe("Hello there, from the qwen model.");
    expect(result.unconsumedSteering).toBeUndefined();
    expect(session.toTranscript().map((entry) => [entry.role, entry.content, entry.midTurn])).toEqual([
      ["user", "Say hello.", undefined],
      ["assistant", "Hello there.", undefined],
      ["user", "use the qwen model", true],
      ["assistant", "Hello there, from the qwen model.", undefined],
    ]);
    expect(turnSteeringManager.isTurnActive(session.id)).toBe(false);
  });

  it("hands back a message sent while the final answer was being written when the loop has no step left", async () => {
    // Past the loop's ceiling the message cannot be read in the turn. It used to be deleted with
    // the queue at turn end: shown as sent, never answered, gone on reload.
    const session = makeSession();
    streamMock.mockImplementation(() => {
      turnSteeringManager.enqueue(session.id, "use the qwen model", "late-steer-01");
      return createTextStream("Hello there.");
    });

    const result = await runTurn({ session, userMessage: "Say hello.", maxIterationsOverride: 1 });

    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(result.response).toBe("Hello there.");
    expect(result.unconsumedSteering).toEqual([{ id: "late-steer-01", text: "use the qwen model" }]);
    expect(session.getHistory().some((message) => message.metadata?.["midTurn"] === true)).toBe(false);
    // Closed with the hand-back: a message sent now is told there is no turn to join.
    expect(turnSteeringManager.isTurnActive(session.id)).toBe(false);
    expect(turnSteeringManager.enqueueIfActive(session.id, "too late")).toBe(false);
  });

  it("hands back a message the loop never reached when the turn ends in forced synthesis", async () => {
    const freshRuntime = await loadFreshRuntimeForToolMode("hybrid");
    // The fresh module graph has its own steering manager; the runtime under test uses that one.
    const { turnSteeringManager: freshSteering } = await import("../agent/turn-steering.js");
    const session = new freshRuntime.AgentSession({ channel: "test", workspacePath, systemPrompt: "You are a test agent." });

    let llmCallCount = 0;
    streamMock.mockImplementation(() => {
      llmCallCount += 1;
      return createDelegateToolCallStream(`steer_synthesis_delegate_${llmCallCount}`, {
        agentName: "mission_coordinator",
        task: `Continue researching after repeated failures (${llmCallCount}).`,
      });
    });
    let delegations = 0;
    freshRuntime.registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        delegations += 1;
        // Sent during the delegation after which the warden stops the loop.
        if (delegations === 2) freshSteering.enqueue(session.id, "try the other region", "synth-steer-01");
        return {
          success: true,
          output: "Delegated result from mission_coordinator — TASK FAILED.\nObserved evidence:\nAll candidate agents failed.",
          metadata: {
            agentName: "mission_coordinator",
            attemptedAgents: ["mission_coordinator"],
            delegationSucceeded: false,
            delegationOutcome: "failure",
            terminalState: "completed",
          },
        };
      },
    });

    const result = await freshRuntime.runTurn({ session, userMessage: "Summarize what happened." });

    expect(result.performance?.finishReason).toBe("delegation_failures_terminal");
    expect(result.response).toBe("synthesized");
    expect(result.unconsumedSteering).toEqual([{ id: "synth-steer-01", text: "try the other region" }]);
    expect(freshSteering.isTurnActive(session.id)).toBe(false);

    freshRuntime.unregisterTool("delegate_to_agent");
  });
});

describe("deriveDelegationTaskFromArgs", () => {
  it("returns the task/query/prompt field when present", () => {
    expect(deriveDelegationTaskFromArgs({ task: "do the thing" })).toBe("do the thing");
    expect(deriveDelegationTaskFromArgs({ query: "look this up" })).toBe("look this up");
    expect(deriveDelegationTaskFromArgs({ prompt: "  trimmed  " })).toBe("trimmed");
  });

  it("falls back to stringifying args that carry genuine string content", () => {
    expect(deriveDelegationTaskFromArgs({ topic: "coffee", style: "haiku" })).toBe('{"topic":"coffee","style":"haiku"}');
  });

  it("returns null for a parse-error sentinel, empty, or all-non-string args", () => {
    // The exact shape that leaked into a delegation in audit a3828367.
    expect(deriveDelegationTaskFromArgs({ _parse_error: true, _raw: "" })).toBeNull();
    expect(deriveDelegationTaskFromArgs({})).toBeNull();
    expect(deriveDelegationTaskFromArgs(undefined)).toBeNull();
    expect(deriveDelegationTaskFromArgs({ task: "   " })).toBeNull();
    expect(deriveDelegationTaskFromArgs({ count: 3, ready: true })).toBeNull();
  });
});