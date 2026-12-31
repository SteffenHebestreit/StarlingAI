import { describe, expect, it } from "vitest";
import { buildLeanSynthesisPrompt, buildSynthesisRequiredDirective } from "../agent/runtime.js";

/**
 * S1 of staged orchestration: the TERMINAL forced-synthesis call has no tools, so
 * it gets a compact synthesis-only prompt instead of the ~24.7K orchestrator
 * monolith. The prompt must KEEP the synthesis-critical rules (grounding, full
 * coverage, no-truncation) while DROPPING routing/tooling machinery, and stay lean.
 */
describe("buildLeanSynthesisPrompt", () => {
  it("keeps synthesis-critical rules and drops routing/tool boilerplate, and is lean", () => {
    const p = buildLeanSynthesisPrompt();
    const lower = p.toLowerCase();

    // Terminal framing — this call cannot route or delegate.
    expect(lower).toContain("no tools");
    expect(lower).toMatch(/do not plan, route, delegate/);
    // Grounding / anti-hallucination.
    expect(lower).toContain("never substitute");
    // Full coverage of multi-item / multi-source evidence.
    expect(lower).toContain("every item");
    expect(lower).toContain("every source");
    // Anti-truncation (incl. the German term the base prompt guards against).
    expect(lower).toContain("abgeschnitten");
    expect(lower).toMatch(/truncat|cut off/);
    // The reply-language rule (a requested language first, then mirroring) + output format. This is
    // the only system prompt the call has, so it carries the whole rule, not "the user's language".
    expect(lower).toContain("reply language: answer in the language the user asked for");
    expect(lower).toContain("the language of the user's latest message");
    expect(lower).toContain("markdown");

    // Genuinely lean — the whole point (well under the ~24.7K monolith).
    expect(p.length).toBeLessThan(2000);
    // ...and free of the routing/swarm machinery the monolith carries.
    expect(lower).not.toContain("search_agents");
    expect(lower).not.toContain("delegate_to_agent");
    expect(lower).not.toContain("orchestration strategy");
  });

  it("includes the assistant name only when provided", () => {
    expect(buildLeanSynthesisPrompt({ assistantName: "Luna" })).toContain('you are "Luna"');
    expect(buildLeanSynthesisPrompt()).not.toContain("If asked your name");
  });
});

/**
 * Honesty floor (audit 0dc158ad): a source-sensitive turn whose research came back
 * partial/thin must NOT get the "copy the exact names and numbers from the evidence"
 * directive — that oversells empty evidence and the model fabricates specifics (it
 * claimed an analog mic has an I2S interface). The directive selection is pure here.
 */
describe("buildSynthesisRequiredDirective", () => {
  it("standard path: instructs synthesis from the grounded evidence blocks", () => {
    const d = buildSynthesisRequiredDirective({});
    expect(d).toContain("[SYNTHESIS REQUIRED]");
    expect(d).toContain("grounded evidence blocks");
    expect(d.toLowerCase()).toContain("copy the exact names");
  });

  it("artifact path: answers the request's questions, lists the attached files, and pastes neither", () => {
    const d = buildSynthesisRequiredDirective({ artifactPaths: ["app/index.html", "report.pdf"] });
    expect(d).toContain("attached to this message as files");
    expect(d).toContain("app/index.html");
    expect(d).toContain("report.pdf");
    // A SHORT summary of what was completed asked for no part of the answer: nothing asked the reply
    // for the error codes a job's report held (E2E core-ix-workflow-job-sourced-report). A request
    // for a deck or a site is answered by the files, so then the list is the reply.
    expect(d).toContain("Write the final answer");
    expect(d).toContain("answer any question the request asked, with the specific facts from the evidence above; "
      + "list each attached file with a one-line description; "
      + "when the files themselves are what was asked for, keep the reply to that list; note anything marked incomplete.");
    expect(d).toContain("Do NOT paste the files' contents into the chat and do NOT delegate again.");
    expect(d).not.toMatch(/SHORT|state what was completed|give what the request asked for/);
    // Must NOT carry the "copy exact names/numbers" framing — there is no evidence block to copy.
    expect(d.toLowerCase()).not.toContain("copy the exact names");
  });

  // Told only that "the file" does not exist yet, the next agent wrote over one that was fetched, or made the one the person had declined.
  it("has the file made that the evidence was wanted for, and says which ones stand there or were declined", () => {
    const plain = buildSynthesisRequiredDirective({});
    const alone = buildSynthesisRequiredDirective({ fileToBeMade: { there: [], declined: [] } });
    expect(alone.startsWith(`${plain} One exception: the file the request asks for does not exist yet.`)).toBe(true);
    expect(alone.endsWith("with ONE delegate_to_agent call to content_writer that carries the content above, and then answer.")).toBe(true);
    const beside = alone.replace("the file the request asks for", "a file the request asks for");
    expect(buildSynthesisRequiredDirective({ fileToBeMade: { there: ["exports/june.csv", "plan.md"], declined: [] } }))
      .toBe(`${beside} exports/june.csv is there already: leave it as it is. plan.md is there already: leave it as it is.`);
    expect(buildSynthesisRequiredDirective({ fileToBeMade: { there: [], declined: ["exports/june.csv"] } }))
      .toBe(`${beside} exports/june.csv was not approved: do not have that one made.`);
  });

  it("partial-evidence path: an HONESTY directive that forbids asserting unverified specifics", () => {
    const d = buildSynthesisRequiredDirective({ partialEvidence: true });
    expect(d).toContain("did NOT complete");
    expect(d).toContain("UNVERIFIED");
    expect(d.toLowerCase()).toContain("never invent a value");
    // Crucially, the fabrication-inducing "copy the exact names and numbers" instruction is GONE.
    expect(d.toLowerCase()).not.toContain("copy the exact names");
    // It still asks for a useful answer, not a refusal (never dead-end).
    expect(d.toLowerCase()).toContain("most useful answer");
  });

  it("artifacts win over partial-evidence (a built deliverable is summarised, not hedged)", () => {
    const d = buildSynthesisRequiredDirective({ artifactPaths: ["deck.html"], partialEvidence: true });
    expect(d).toContain("attached to this message as files");
    expect(d).not.toContain("did NOT complete");
  });

  // E2E 2026-10-07: the coder's script was attached, so the artifact branch told the orchestrator
  // "The orchestration is COMPLETE … state what was completed" over figures nothing had computed.
  it("a run that masked figures no tool returned gets an honest directive, ahead of the artifact one", () => {
    const line = "7 code executions, none completed with output (4 failed, 3 printed nothing); "
      + "2 figures in the run's account appear in no tool result and are masked as [not observed]";
    const d = buildSynthesisRequiredDirective({
      artifactPaths: ["generated/primes.js"],
      partialEvidence: true,
      unobservedRuns: [{ agent: "coder", line, files: ["generated/primes.js"] }],
    });
    expect(d.startsWith("[SYNTHESIS REQUIRED]")).toBe(true);
    expect(d).toContain("The delegated run of coder stated figures that no tool returned");
    expect(d).toContain("name the files it wrote (generated/primes.js) as written but not run successfully");
    expect(d).not.toContain("other deliverables");
    expect(d).toContain(line);
    expect(d).toContain("[not observed]");
    expect(d).toContain("Do NOT delegate again");
    expect(d).not.toContain("is COMPLETE");
    expect(d.toLowerCase()).not.toContain("copy the exact names");
    expect(d).not.toContain("did NOT complete");
    // Another agent's file of the same turn is a deliverable, not the masked run's unrun output.
    const mixed = buildSynthesisRequiredDirective({
      artifactPaths: ["generated/primes.js", "generated/report.html"],
      unobservedRuns: [{ agent: "coder", line, files: ["generated/primes.js"] }],
    });
    expect(mixed).toContain("name the files it wrote (generated/primes.js) as written but not run successfully");
    expect(mixed).toContain("The turn's other deliverables are attached to this message as files (generated/report.html)");
    // No files, no files clause; no masked run, the directive it was.
    expect(buildSynthesisRequiredDirective({ unobservedRuns: [{ agent: "coder", line }] })).not.toContain("name the files");
    expect(buildSynthesisRequiredDirective({ artifactPaths: ["deck.html"], unobservedRuns: [] }))
      .toBe(buildSynthesisRequiredDirective({ artifactPaths: ["deck.html"] }));
  });
});
