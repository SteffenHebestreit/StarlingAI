/**
 * looksLikeHallucinatedTruncationClaim catches a model's excuse that its evidence was cut off. A
 * notice a program put on data it shortened is not one. Harness lab 2026-12-14: every tool result
 * over MAX_TOOL_RESULT_CHARS carried truncateToolResult's notice, read as a claim, and was dropped
 * as boilerplate — the biggest page a run read never became a finding.
 */
import { describe, expect, it } from "vitest";
import { looksLikeHallucinatedTruncationClaim } from "../agent/container-failure.js";
import {
  buildInterruptedSubAgentOutput,
  looksLikeInterruptedEvidenceBoilerplate,
  resolveInterruptedEvidenceSnippets,
} from "../agent/sub-agent-interruption.js";
import type { LLMMessage } from "../providers/lmstudio.js";
import { isWebReachingToolName } from "../tools/agent-routing.js";
import { truncateToolResult } from "../tools/result-shaping.js";

const PAGE = Array.from({ length: 900 }, (_, i) => `Sorte ${i + 1} aus dem Moosgrund: ${(i % 17) + 3},90 € je 100 g`).join("\n");

describe("a program's notice of a cut", () => {
  it("leaves a tool result cut to the result cap counted as evidence", () => {
    for (const tool of ["web_fetch", "browser_navigate"]) {
      const cut = truncateToolResult(PAGE, tool);
      expect(cut).toContain(`[${tool} output truncated: original ${PAGE.length} chars`);
      expect(looksLikeHallucinatedTruncationClaim(cut), tool).toBe(false);
      expect(looksLikeInterruptedEvidenceBoilerplate(cut), tool).toBe(false);
    }
  });

  it("is no claim in the other shapes the runtime and the tools write it in", () => {
    const notices = [
      "[Output truncated at 65536 bytes]",
      "\n… [truncated — this tool result was clamped to fit the context window]",
      "[... truncated for evidence relay; full content available via the delegation tool result ...]",
    ];
    for (const notice of notices) {
      expect(looksLikeHallucinatedTruncationClaim(`Pod moosgrund-api: 3 restarts\n\n${notice}`), notice).toBe(false);
    }
  });
});

describe("a model's claim of a cut", () => {
  it("stays one, in English and in German", () => {
    expect(looksLikeHallucinatedTruncationClaim("The workflow output appears truncated — it cuts off at \"CRITICAL CORRECTION\".")).toBe(true);
    expect(looksLikeHallucinatedTruncationClaim("Das Ergebnis ist abgeschnitten, deshalb kann ich keine Preise nennen.")).toBe(true);
  });

  it("stays one beside a program's notice", () => {
    const answer = `${truncateToolResult(PAGE, "web_fetch")}\n\nThe tool output was cut off, so the prices are not visible.`;
    expect(looksLikeHallucinatedTruncationClaim(answer)).toBe(true);
  });
});

/** A page's own words that read like a claim of a cut, and a model's claim of one. */
const NOTES = "Release notes 4.2 of the Moosgrund exporter: fixed a bug where the export result was truncated after 2 GB on some file systems; the import now keeps the original file dates.";
const CLAIM = "The tool output was cut off, so the prices are not visible in my context and I cannot list them.";

describe("a web page's text that reads like a claim of a cut", () => {
  it("is evidence when it is a page's text, and a claim when a model wrote it", () => {
    expect(looksLikeInterruptedEvidenceBoilerplate(NOTES)).toBe(true);
    expect(looksLikeInterruptedEvidenceBoilerplate(NOTES, { pageText: true })).toBe(false);
    expect(looksLikeInterruptedEvidenceBoilerplate(`web_fetch: ${NOTES}`, { pageText: true })).toBe(false);
  });

  it("stays among an interrupted run's recorded snippets, by their tool label", () => {
    const snippets = resolveInterruptedEvidenceSnippets({
      recentEvidenceSnippets: [`web_fetch: ${NOTES}`, `delegate_task: ${CLAIM}`],
      pageTextTool: isWebReachingToolName,
    });
    expect(snippets).toEqual([`web_fetch: ${NOTES}`]);
  });

  it("stays among the snippets taken from the history, by the tool its call named", () => {
    const history: LLMMessage[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "web_fetch", arguments: "{}" } },
          { id: "c2", type: "function", function: { name: "delegate_task", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: NOTES },
      { role: "tool", tool_call_id: "c2", content: CLAIM },
    ];
    expect(resolveInterruptedEvidenceSnippets({ history, pageTextTool: isWebReachingToolName })).toEqual([`web_fetch: ${NOTES}`]);
  });

  it("reaches the interrupted run's output, and the model's claim does not", () => {
    const output = buildInterruptedSubAgentOutput({
      agentName: "probe",
      reason: "timed out after 60000ms",
      toolNames: ["web_fetch", "delegate_task"],
      toolCount: 2,
      iterations: 2,
      artifacts: [],
      evidenceSnippets: [`web_fetch: ${NOTES}`, `delegate_task: ${CLAIM}`],
      pageTextTool: isWebReachingToolName,
    });
    expect(output).toContain(`- ${NOTES}`);
    expect(output).not.toContain("prices are not visible");
  });
});
