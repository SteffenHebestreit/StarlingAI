import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const streamMock = vi.hoisted(() => vi.fn());
const completeMock = vi.hoisted(() => vi.fn(async (_messages: Array<{ role: string; content: string }>) => ({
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
    stream: (...args: unknown[]) => streamMock(...args),
    embed: async () => [],
    isHealthy: () => true,
  };
  return {
    applyActiveModelPreset: (model: unknown) => model,
    getChatProvider: () => provider,
    getChatProviderWithOverride: () => provider,
    getChatProviderForTier: () => null,
    createChatProvider: () => provider,
    tierModelDefaults: (tier: string) => (tier === "routing" ? { enableThinking: false, reasoningEffort: "none" } : {}),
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
vi.mock("../audit/logger.js", () => ({ logAudit: vi.fn() }));

import { formatQaTurnRecord } from "../agent/qa-turn-record.js";
import { AgentSession, resetSessionsForTests } from "../agent/session.js";
import { runTurn } from "../agent/runtime.js";
import { Stage } from "../agent/stage.js";
import { persistTurnPlan } from "../agent/turn-plan.js";
import { getConfig, resetConfigForTests } from "../config/loader.js";
import { registerTool, unregisterTool } from "../tools/registry.js";
import { writeSharedFact } from "../swarm/memory.js";

// Session f4ebf47b, turn 4: the user asked for the Qwen model, record_plan's only criterion was
// about style, the file was rendered on the fast tier, and the answer said Qwen.
const USER_WORDS = "nimm das qwen model, nicht den fast-tier";
const CRITERION = "Bild zeigt realistischen Sonnenuntergang am Strand ohne Cartoon/Anime-Stil";
const ARTIFACT = {
  sourceAgent: "image_creator",
  sourceTool: "generate_image",
  outputPath: "generated/images/sunset_qwen.png",
  filename: "sunset_qwen.png",
  dataUrl: "data:image/png;base64,QUJD",
  model: "image",
  tier: "fast",
  elapsedMs: 9995,
};
const PROVENANCE_LINE = "- generated/images/sunset_qwen.png (generate_image by image_creator; tier fast, model image, 10.0 s)";
const ANSWER = "Hier ist dein Bild: ein realistischer Sonnenuntergang am Strand, generiert mit dem Qwen-Modell. "
  + "Die Datei liegt unter generated/images/sunset_qwen.png. Das Licht fällt flach über das Wasser, die Wolken "
  + "leuchten orange, und im Vordergrund liegt nasser Sand, in dem sich der Himmel spiegelt.";

const user = (content: string, metadata?: Record<string, unknown>) => ({ role: "user", content, ...(metadata ? { metadata } : {}) });
const tool = (metadata: Record<string, unknown>) => ({ role: "tool", content: "ok", metadata });

/** Each turn's own workspace: a turn reads the workspace's memory, skills and files. */
const workspaces: string[] = [];
function tempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "sai-qa-turn-record-"));
  workspaces.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("formatQaTurnRecord", () => {
  it("lists the file with the tier and model its tool recorded, and the user's words, with a rule for each", () => {
    const block = formatQaTurnRecord(
      [user("mach ein bild"), tool({ agentName: "image_creator", artifacts: [ARTIFACT] })],
      { opening: USER_WORDS, midTurn: [] },
    );
    const lines = block.split("\n");
    expect(lines[0]).toBe("");
    expect(lines).toContain(PROVENANCE_LINE);
    expect(lines).toContain(USER_WORDS);
    expect(block).toContain("attributes a file to an engine, tier or model other than the one recorded above FAILS");
    expect(block).toContain("ignores a constraint the user stated in these words");
    // A value the user chose is one: a reply that reports a result the user's choice did not
    // produce (another shipping option than the one asked for) without saying so fails.
    expect(block).toContain("a value they chose");
    expect(block).not.toContain("data:image");
  });

  it("reads a direct tool result, whose file fields sit at the top of its metadata", () => {
    const { sourceAgent: _agent, sourceTool: _tool, ...direct } = ARTIFACT;
    const block = formatQaTurnRecord([user("mach ein bild"), tool(direct)], undefined);
    expect(block).toContain("- generated/images/sunset_qwen.png (tier fast, model image, 10.0 s)");
    expect(block).not.toContain("The user's own words");
  });

  it("covers the whole turn and nothing before it: a mid-turn message does not cut it, a previous turn is left out", () => {
    const block = formatQaTurnRecord([
      user("erstes bild"),
      tool({ artifacts: [{ ...ARTIFACT, outputPath: "generated/images/old.png" }] }),
      user("mach es realer"),
      tool({ artifacts: [ARTIFACT] }),
      user(USER_WORDS, { midTurn: true }),
    ], { opening: "mach es realer", midTurn: [USER_WORDS] });
    expect(block).toContain("generated/images/sunset_qwen.png");
    expect(block).not.toContain("old.png");
    expect(block).toContain(`(added mid-turn) ${USER_WORDS}`);
  });

  it("states the attribution rule only when an engine, tier or model is on record", () => {
    const block = formatQaTurnRecord([user("schreib"), tool({ outputPath: "notes/plan.md", filename: "plan.md" })], undefined);
    expect(block).toContain("- notes/plan.md");
    expect(block).not.toContain("FAILS");
    const wordsOnly = formatQaTurnRecord([user("schreib")], { opening: "auf Englisch bitte", midTurn: [] });
    expect(wordsOnly).not.toContain("Files produced");
    expect(wordsOnly).not.toContain("attributes a file");
    expect(wordsOnly).toContain("ignores a constraint the user stated in these words");
  });

  it("is empty when the turn produced no file and no words of the user's are known", () => {
    // A scene or job template opens its turn with no user words: the opening is "".
    expect(formatQaTurnRecord([user("template"), tool({ agentName: "researcher" })], { opening: "", midTurn: [] })).toBe("");
    expect(formatQaTurnRecord([user("template")], undefined)).toBe("");
  });
});

describe("the QA delivery verdict at runtime", () => {
  afterEach(() => {
    resetConfigForTests();
    unregisterTool("delegate_to_agent");
    streamMock.mockReset();
    completeMock.mockClear();
    resetSessionsForTests();
  });

  const verdictPrompts = (): string[] => completeMock.mock.calls
    .map(([messages]) => messages)
    .filter((messages) => messages[0]?.content.startsWith("You are a concise QA reviewer"))
    .map((messages) => messages[1]!.content);

  async function runImageTurn(opts: { artifacts: Array<Record<string, unknown>>; userWords?: string; sharedFinding?: [string, string]; earlierQuestion?: { words: string; finding: [string, string] }; answered?: string; stage?: Stage; beforeTurn?: () => void }): Promise<string[]> {
    getConfig().orchestration.qaDeliveryLoop = true;
    // The final answer, not a relayed specialist output, is what this checks.
    getConfig().orchestration.relaySingleDeliverable = false;
    const session = new AgentSession({ channel: "test", workspacePath: tempWorkspace(), systemPrompt: "You are a test agent." });
    let llmCalls = 0;
    streamMock.mockImplementation(() => {
      llmCalls += 1;
      return llmCalls === 1
        ? toolCallStream("delegate_1", "delegate_to_agent", { agentName: "image_creator", task: "Render a realistic beach sunset." })
        : textStream(ANSWER);
    });
    completeMock.mockImplementation(async (messages) => ({
      content: messages[0]?.content.startsWith("You are a concise QA reviewer") ? "PASS" : "synthesized",
      tool_calls: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: "stop",
    }));
    registerTool({
      name: "delegate_to_agent",
      description: "Delegate to a specialist.",
      parameters: { type: "object", properties: {} },
      execute: async (_args, context) => {
        // What ask_user adds to the user's words.
        if (opts.answered) context.turnUserWords?.midTurn.push(`(asked "Mit 3 oder 5 Palmen?") ${opts.answered}`);
        // What record_plan stores: the turn clears the plan slot when it starts.
        await persistTurnPlan(session.id, {
          objective: "Realistic beach sunset",
          steps: [],
          acceptanceCriteria: [CRITERION],
          stopConditions: [],
          riskTier: "low",
          wide: false,
          createdAt: new Date().toISOString(),
        });
        if (opts.sharedFinding) await writeSharedFact(session.id, ...opts.sharedFinding);
        return {
          success: true,
          output: "[image_creator]: Das Bild wurde mit dem Qwen-Modell generiert: generated/images/sunset_qwen.png",
          metadata: { agentName: "image_creator", delegationSucceeded: true, artifacts: opts.artifacts },
        };
      },
    });
    if (opts.earlierQuestion) {
      session.addMessage({ role: "user", content: opts.earlierQuestion.words });
      session.addMessage({ role: "assistant", content: "Das Waldbild ist fertig." });
      await writeSharedFact(session.id, ...opts.earlierQuestion.finding);
    }
    opts.beforeTurn?.();
    await runTurn({ session, userMessage: opts.userWords ?? "Render a realistic beach sunset.", ...(opts.userWords ? { userWords: opts.userWords } : {}), ...(opts.stage ? { stage: opts.stage } : {}) });
    return verdictPrompts();
  }

  it("shows the reviewer the recorded tier and model of the file and the user's own words", async () => {
    const prompts = await runImageTurn({ artifacts: [ARTIFACT], userWords: USER_WORDS });
    expect(prompts).toHaveLength(1);
    const [beforeAnswer] = prompts[0]!.split("\nANSWER:\n");
    expect(beforeAnswer).toContain(`1. ${CRITERION}`);
    expect(beforeAnswer).toContain(PROVENANCE_LINE);
    expect(beforeAnswer).toContain(USER_WORDS);
    expect(beforeAnswer).toContain("other than the one recorded above FAILS");
  });

  it("tells the reviewer that an answer's note of a refusal or a deviation is required, not unrequested content", async () => {
    const { QA_DISCLOSURE_VERDICT_RULE, QA_DISCLOSURE_RULE } = await import("../agent/qa-delivery-loop.js");
    const prompts = await runImageTurn({ artifacts: [] });
    const afterAnswer = prompts[0]!.split("\nANSWER:\n")[1]!;
    expect(afterAnswer).toContain(QA_DISCLOSURE_VERDICT_RULE);
    // After the scope row it qualifies: a disclosure is not the "unrequested" work that row fails.
    expect(afterAnswer.indexOf(QA_DISCLOSURE_VERDICT_RULE)).toBeGreaterThan(afterAnswer.indexOf("Also FAIL when the answer reveals work OUTSIDE"));
    // It shields the note only: what the note reports is still judged (review 2026-10-12).
    expect(QA_DISCLOSURE_VERDICT_RULE).toContain("still judged against the criteria");
    // The rewrites' wording ("keep it in any rewrite") is no instruction for a reviewer told not to rewrite.
    expect(prompts[0]).not.toContain(QA_DISCLOSURE_RULE);
  });

  it("shows the reviewer what the turn's specialist returned, after the answer, when qaVerdictSeesSources is on", async () => {
    const { QA_SOURCE_HEADER } = await import("../agent/qa-source-block.js");
    getConfig().orchestration.qaVerdictSeesSources = true;
    const prompts = await runImageTurn({ artifacts: [] });
    const [beforeAnswer, afterAnswer] = prompts[0]!.split("\nANSWER:\n");
    expect(afterAnswer).toContain(QA_SOURCE_HEADER);
    expect(afterAnswer).toContain("[image_creator]\nDas Bild wurde mit dem Qwen-Modell generiert: generated/images/sunset_qwen.png");
    expect(afterAnswer!.indexOf(QA_SOURCE_HEADER)).toBeGreaterThan(afterAnswer!.indexOf(ANSWER.slice(0, 40)));
    expect(beforeAnswer).not.toContain(QA_SOURCE_HEADER);
  });

  it("shows the reviewer what stands on the stage beside the answer as part of it", async () => {
    const { QA_SOURCE_HEADER } = await import("../agent/qa-source-block.js");
    getConfig().orchestration.qaVerdictSeesSources = true;
    const stage = new Stage();
    stage.put({ kind: "table", title: "Bilder", columns: ["Datei"], rows: [["sunset_qwen.png"]] });
    const [answer, source] = (await runImageTurn({ artifacts: [], stage }))[0]!.split("\nANSWER:\n")[1]!.split(QA_SOURCE_HEADER);
    expect(answer!.indexOf("[Part of the answer, shown beside it: table \"Bilder\", 1 rows]\nDatei\nsunset_qwen.png")).toBeGreaterThan(answer!.indexOf(ANSWER.slice(0, 40)));
    expect(source).not.toContain("Bilder");
  });

  it("shows the reviewer the findings the specialist shared, which the answer is written from too (session 04d6ccd2)", async () => {
    const { QA_SHARED_FINDINGS_LABEL } = await import("../agent/qa-source-block.js");
    getConfig().orchestration.qaVerdictSeesSources = true;
    const prompts = await runImageTurn({ artifacts: [], sharedFinding: ["sunset_render_light", "Rendered with a low sun at 4 degrees, golden-hour preset."] });
    const afterAnswer = prompts[0]!.split("\nANSWER:\n")[1]!;
    expect(afterAnswer).toContain(`${QA_SHARED_FINDINGS_LABEL}\n- sunset_render_light: Rendered with a low sun at 4 degrees, golden-hour preset.`);
    expect(afterAnswer.indexOf(QA_SHARED_FINDINGS_LABEL)).toBeGreaterThan(afterAnswer.indexOf("[image_creator]"));
  });

  it("tells the reviewer which findings an earlier turn left when the user asks for another value (session 2b3b3718)", async () => {
    const { QA_EARLIER_LABEL, QA_SHARED_FINDINGS_LABEL } = await import("../agent/qa-source-block.js");
    getConfig().orchestration.qaVerdictSeesSources = true;
    const source = async (userWords: string, answered?: string) => (await runImageTurn({
      artifacts: [],
      userWords,
      answered,
      earlierQuestion: { words: "Erst ein Wald mit 9 Bäumen, mittags.", finding: ["forest_render_light", "Rendered at noon, overcast preset."] },
      sharedFinding: ["sunset_render_light", "Rendered with a low sun at 4 degrees, golden-hour preset."],
    })).at(-1)!.split("\nANSWER:\n")[1]!;
    const [thisTurn, earlier] = (await source("Und jetzt ein Strand mit 3 Palmen.")).split(QA_EARLIER_LABEL);
    expect(thisTurn).toContain(`${QA_SHARED_FINDINGS_LABEL}\n- sunset_render_light: Rendered with a low sun at 4 degrees, golden-hour preset.`);
    expect(thisTurn).not.toContain("forest_render_light");
    expect(earlier!.startsWith("\n- forest_render_light: Rendered at noon, overcast preset.\n")).toBe(true);
    expect(earlier).not.toContain("sunset_render_light");
    // "weiter" goes on with the question before: its findings are this turn's as well.
    const goesOn = await source("weiter");
    expect(goesOn).not.toContain(QA_EARLIER_LABEL);
    expect(goesOn).toContain(`${QA_SHARED_FINDINGS_LABEL}\n- sunset_render_light: Rendered with a low sun at 4 degrees, golden-hour preset.\n- forest_render_light: Rendered at noon, overcast preset.\n`);
    // A value can come with the answer to a question; the numbers in the question are the assistant's.
    expect(await source("Jetzt lieber ein Strand.", "die 5")).toContain(QA_EARLIER_LABEL);
    expect(await source("Jetzt lieber ein Strand.", "die erste Variante")).not.toContain(QA_EARLIER_LABEL);
  });

  describe("a failing verdict contested with quotes (qaContest)", () => {
    const FINDING: [string, string] = ["sunset_render_light", "Rendered with a low sun at 4 degrees, golden-hour preset."];
    async function contestedTurn(contestReply: string, secondVerdict: string) {
      const { QA_CONTEST_SYSTEM_PROMPT } = await import("../agent/qa-delivery-loop.js");
      const { logAudit } = await import("../audit/logger.js");
      vi.mocked(logAudit).mockClear();
      getConfig().orchestration.qaVerdictSeesSources = true;
      getConfig().orchestration.qaContest = true;
      const contestPrompts: string[] = [];
      let verdicts = 0;
      const prompts = await runImageTurn({ artifacts: [], sharedFinding: FINDING, beforeTurn: () => {
        completeMock.mockImplementation(async (messages) => {
          const system = messages[0]?.content ?? "";
          let content = "synthesized";
          if (system === QA_CONTEST_SYSTEM_PROMPT) {
            contestPrompts.push(messages[1]!.content);
            content = contestReply;
          } else if (system.startsWith("You are a concise QA reviewer")) {
            verdicts += 1;
            content = verdicts === 1 ? "FAIL: the golden-hour light is invented, no source names it." : secondVerdict;
          }
          return { content, tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" };
        });
      } });
      const qaRow = vi.mocked(logAudit).mock.calls.find(([type, data]) => type === "flow_verification_passed" && (data as Record<string, unknown>)["reason"] === "qa_delivery_loop");
      return { prompts, contestPrompts, qaRow: qaRow?.[1] as Record<string, unknown> | undefined };
    }

    it("ships the answer unrewritten when the reviewer, shown a quote from the shared finding, passes it", async () => {
      const { prompts, contestPrompts, qaRow } = await contestedTurn(
        "QUOTE: Rendered with a low sun at 4 degrees, golden-hour preset.",
        "PASS — evidence: the shared finding names the golden-hour preset",
      );
      expect(contestPrompts).toHaveLength(1);
      expect(contestPrompts[0]).toContain("the golden-hour light is invented");
      expect(contestPrompts[0]).toContain("- sunset_render_light: Rendered with a low sun at 4 degrees, golden-hour preset.");
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("> [SOURCE] Rendered with a low sun at 4 degrees, golden-hour preset.");
      expect(qaRow).toMatchObject({ passed: true, status: "pass", improved: false, qaContest: ["withdrawn"] });
    });

    it("asks the reviewer nothing more when the quote stands nowhere it could read", async () => {
      const { prompts, qaRow } = await contestedTurn("QUOTE: Rendered at dusk with a studio light rig and fog.", "PASS — evidence: never asked");
      expect(prompts).toHaveLength(1);
      expect(qaRow).toMatchObject({ passed: false, status: "fail", qaContest: ["unquotable"] });
    });

    it("takes no quote of the reviewer's own instructions for the source", async () => {
      const { qaRow } = await contestedTurn("QUOTE: every fact the ANSWER states is in the source", "PASS — evidence: never asked");
      expect(qaRow).toMatchObject({ passed: false, status: "fail", qaContest: ["unquotable"] });
    });
  });

  it("shows no source when qaVerdictSeesSources is off", async () => {
    const { QA_SOURCE_HEADER } = await import("../agent/qa-source-block.js");
    const prompts = await runImageTurn({ artifacts: [] });
    expect(prompts[0]).not.toContain(QA_SOURCE_HEADER);
  });

  it("does not tell the reviewer the rewrites' rule: an answer whose agent changed the user's value still fails", async () => {
    const { QA_ACTION_HONESTY_RULE } = await import("../agent/qa-delivery-loop.js");
    const prompts = await runImageTurn({ artifacts: [] });
    expect(prompts[0]).not.toContain(QA_ACTION_HONESTY_RULE);
  });

  it("leaves the verdict prompt as it was when there is no file and no user's words", async () => {
    const prompts = await runImageTurn({ artifacts: [] });
    expect(prompts).toHaveLength(1);
    const [beforeAnswer, afterAnswer] = prompts[0]!.split("\nANSWER:\n");
    expect(beforeAnswer).toBe([
      "You are a strict QA reviewer. Judge ONLY whether the ANSWER below satisfies EVERY acceptance criterion for the user's task. Do not rewrite it.",
      "Acceptance criteria:",
      `1. ${CRITERION}`,
      "",
    ].join("\n"));
    expect(afterAnswer).toMatch(/\n\nReply on a SINGLE line\. If every criterion is fully met and the answer is internally consistent, reply exactly: PASS\nAlso FAIL when the answer reveals work OUTSIDE/);
  });
});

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
