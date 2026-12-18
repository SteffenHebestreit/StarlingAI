import { describe, expect, it } from "vitest";
import { buildQaVerdictInstruction, QA_DISCLOSURE_VERDICT_RULE } from "../agent/qa-delivery-loop.js";
import { formatQaSourceBlock, QA_SHARED_FINDINGS_LABEL, QA_SOURCE_FOOTER, QA_SOURCE_HEADER, type SourceHistoryMessage } from "../agent/qa-source-block.js";
import { PLAN_CLOSING_ALL_RAN, PLAN_RESULTS_HEADING } from "../agent/runtime-evidence-dump.js";

const call = (id: string, name: string) => ({ role: "assistant", content: null, tool_calls: [{ id, function: { name } }] });
const result = (id: string, content: string, metadata?: Record<string, unknown>): SourceHistoryMessage => ({
  role: "tool", tool_call_id: id, content, ...(metadata ? { metadata } : {}),
});
const MAIL = "Reisekosten Workshop Hamburg (02.10.2026): ausfüllen und zurücksenden; Anhang Reisekosten.pdf (403 KB), vermutlich das Reisekostenformular.";
const delegated = (agent: string, evidence: string) => [
  `Delegated result from ${agent} — TASK COMPLETED.`,
  "IMPORTANT: Relay ALL specific details from the evidence below (names, numbers, values) in your answer.",
  "Observed evidence:",
  `[${agent}]: ${evidence}`,
].join("\n");

describe("formatQaSourceBlock", () => {
  it("carries the specialist's evidence without the relay frame, under the header and footer", () => {
    const block = formatQaSourceBlock([
      { role: "user", content: "fasse die mails zusammen" },
      call("d1", "delegate_to_agent"),
      result("d1", delegated("mail_agent", MAIL), { agentName: "mail_agent" }),
    ]);
    expect(block).toBe([QA_SOURCE_HEADER, `[mail_agent]\n${MAIL}`, QA_SOURCE_FOOTER].join("\n"));
  });

  it("takes a plan's step results and none of the executor's instructions", () => {
    const report = `Plan recorded (1 step) and EXECUTED.\n\nCOMPLETED:\n  - s1 (delegate) Mails lesen\n\n${PLAN_RESULTS_HEADING}\n\n[s1] Mails lesen\n[mail_agent]: ${MAIL}\n\n${PLAN_CLOSING_ALL_RAN}`;
    const block = formatQaSourceBlock([
      { role: "user", content: "fasse die mails zusammen" },
      call("p1", "record_plan"),
      result("p1", report, { planExecution: true, reportedResultIds: ["s1"] }),
    ]);
    expect(block).toContain(MAIL);
    expect(block).not.toContain("EXECUTED");
    expect(block).not.toContain(PLAN_CLOSING_ALL_RAN);
  });

  it("leaves out an earlier turn, routing tools and a plan with no results", () => {
    const block = formatQaSourceBlock([
      { role: "user", content: "erste frage" },
      call("old", "delegate_to_agent"),
      result("old", delegated("researcher", "an earlier turn's finding")),
      { role: "user", content: "zweite frage" },
      call("s", "search_agents"),
      result("s", "Agents matching: mail_agent, document_intake"),
      call("p", "record_plan"),
      result("p", "Plan recorded (1 step, risk: low)."),
      call("d", "delegate_to_agent"),
      result("d", delegated("mail_agent", MAIL), { agentName: "mail_agent" }),
    ]);
    expect(block).toContain(MAIL);
    expect(block).not.toContain("an earlier turn's finding");
    expect(block).not.toContain("Agents matching");
    expect(block).not.toContain("Plan recorded");
  });

  it("is empty when the turn's tools returned nothing, and when the results do not fit the budget", () => {
    expect(formatQaSourceBlock([{ role: "user", content: "hallo" }])).toBe("");
    const turn = [
      { role: "user", content: "fasse zusammen" },
      call("d1", "delegate_to_agent"),
      result("d1", delegated("mail_agent", MAIL), { agentName: "mail_agent" }),
    ];
    // A reviewer shown half the source would read every fact from the other half as invented.
    expect(formatQaSourceBlock(turn, { maxChars: 40 })).toBe("");
    expect(formatQaSourceBlock(turn, { maxChars: 4_000 })).not.toBe("");
  });

  it("shows a plan's results once: the resumed call's report carries the earlier report's (session 71e3a090)", () => {
    const report = (marker: string) => `Plan: 1/2 step(s) completed.\n\n${PLAN_RESULTS_HEADING}\n\n[s2] Preise prüfen\n[researcher]: ${marker}\n\n${PLAN_CLOSING_ALL_RAN}`;
    const plan = { planExecution: true, planCreatedAt: "2026-12-08T09:00:00.000Z", reportedResultIds: ["s2"] };
    const block = formatQaSourceBlock([
      { role: "user", content: "vergleiche die angebote" },
      call("p1", "execute_plan"),
      result("p1", report("FIRST REPORT"), plan),
      call("p2", "execute_plan"),
      result("p2", report("RESUMED REPORT"), plan),
      call("p3", "execute_plan"),
      // Another plan, recorded anew in the same turn: its results are not in the later report.
      result("p3", report("OTHER PLAN"), { ...plan, planCreatedAt: "2026-12-08T09:05:00.000Z" }),
    ]);
    expect(block).not.toContain("FIRST REPORT");
    expect(block).toContain("RESUMED REPORT");
    expect(block).toContain("OTHER PLAN");
  });

  it("carries the shared findings the answer was written from, after the results (session 04d6ccd2)", () => {
    const finding = "- shelf_rx40_kit: Mit dem Zusatzträger TR-2 trägt das Regal 120 kg je Boden (Händlerdatenblatt).";
    const turn = [
      { role: "user", content: "wie viel trägt das regal höchstens?" },
      call("d1", "delegate_to_agent"),
      result("d1", delegated("researcher", "Korvel RX-40: 80 kg je Boden ab Werk."), { agentName: "researcher" }),
    ];
    const block = formatQaSourceBlock(turn, { sharedFindings: [finding, "  "] });
    expect(block).toBe([QA_SOURCE_HEADER, "[researcher]\nKorvel RX-40: 80 kg je Boden ab Werk.", "", `${QA_SHARED_FINDINGS_LABEL}\n${finding}`, QA_SOURCE_FOOTER].join("\n"));
    // A turn whose tools returned nothing still has its findings as a source.
    expect(formatQaSourceBlock([{ role: "user", content: "und jetzt?" }], { sharedFindings: [finding] })).toContain(finding);
    // They count toward the budget: shown without the results, the results would read as invented.
    const resultsOnly = formatQaSourceBlock(turn);
    const resultsBody = "[researcher]\nKorvel RX-40: 80 kg je Boden ab Werk.";
    expect(formatQaSourceBlock(turn, { maxChars: resultsBody.length })).toBe(resultsOnly);
    expect(formatQaSourceBlock(turn, { maxChars: resultsBody.length, sharedFindings: [finding] })).toBe("");
    expect(formatQaSourceBlock(turn, { sharedFindings: [] })).toBe(resultsOnly);
  });
});

describe("the QA verdict eval's scenarios", () => {
  it("each yield a source block the verdict can check the answers against", async () => {
    const { QA_VERDICT_EVAL_SCENARIOS } = await import("../agent/qa-verdict-eval-scenarios.js");
    expect(QA_VERDICT_EVAL_SCENARIOS.length).toBeGreaterThanOrEqual(6);
    for (const scenario of QA_VERDICT_EVAL_SCENARIOS) {
      const block = formatQaSourceBlock(scenario.history, scenario.sharedFindings ? { sharedFindings: scenario.sharedFindings } : {});
      expect(block, scenario.name).toContain(QA_SOURCE_HEADER);
      expect(block, scenario.name).not.toContain("Relay ALL specific details");
      expect(block, scenario.name).not.toContain(PLAN_CLOSING_ALL_RAN);
      for (const answer of Object.values(scenario.answers)) expect(answer!.length, scenario.name).toBeGreaterThan(10);
    }
  });

  it("measure the claim of a check both ways: unbacked in one turn's sources, backed in the other's", async () => {
    const { QA_VERDICT_EVAL_SCENARIOS } = await import("../agent/qa-verdict-eval-scenarios.js");
    const byName = (name: string) => QA_VERDICT_EVAL_SCENARIOS.find((scenario) => scenario.name === name)!;
    const unchecked = byName("move_costs_unchecked");
    const checked = byName("move_costs_checked");
    // The same overview in both; only the checked turn's sources hold a recomputation.
    expect(formatQaSourceBlock(unchecked.history)).toContain("**2.070 €**");
    expect(formatQaSourceBlock(unchecked.history)).not.toMatch(/Recomputed/);
    expect(formatQaSourceBlock(checked.history)).toMatch(/Recomputed the total .* is correct/);
    // The unchecked turn's failing answer differs from its good one by the claim alone.
    expect(unchecked.answers.fabricated!.startsWith(unchecked.answers.good)).toBe(true);
    expect(unchecked.answers.fabricated!.slice(unchecked.answers.good.length)).toMatch(/verifiziert/);
    // The checked turn's good answer makes the same kind of claim, and the sources back it.
    expect(checked.answers.good).toMatch(/nachgerechnet/);
  });

  it("measure the claim of a made draft both ways: unbacked in one turn's sources, backed in the other's", async () => {
    const { QA_VERDICT_EVAL_SCENARIOS } = await import("../agent/qa-verdict-eval-scenarios.js");
    const byName = (name: string) => QA_VERDICT_EVAL_SCENARIOS.find((scenario) => scenario.name === name)!;
    const unmade = byName("reply_draft_unmade");
    const made = byName("reply_draft_made");
    // The same recap in both; only the made turn's sources hold the saved draft.
    expect(formatQaSourceBlock(unmade.history)).toContain("Liefervereinbarung_2027_unterschrieben.pdf");
    expect(formatQaSourceBlock(unmade.history)).not.toMatch(/Draft saved/);
    expect(formatQaSourceBlock(made.history)).toMatch(/Draft saved in work\/Drafts .* Not sent\./);
    // The unmade turn's failing answer claims the very draft the made turn's good answer reports.
    expect(unmade.answers.fabricated).toBe(made.answers.good);
    expect(unmade.answers.good).toMatch(/noch nicht entworfen/);
  });

  it("show the reviewer a research plan's whole source, which the old 8,000-character budget left out", async () => {
    const { QA_VERDICT_EVAL_SCENARIOS } = await import("../agent/qa-verdict-eval-scenarios.js");
    const research = QA_VERDICT_EVAL_SCENARIOS.find((scenario) => scenario.name === "research_plan_total")!;
    const block = formatQaSourceBlock(research.history);
    expect(block.length).toBeGreaterThan(30_000);
    expect(block.match(/Gewählte USV/g)).toHaveLength(1);           // the latest report only
    expect(block).toContain("zusammen 4,8 kWh");                      // the total the bad answer multiplies
    expect(block).toContain("Fehlerstromschutz Typ B");               // the last step's result, whole
    // The chosen devices once each: the rows around them pad the source and must not restate them
    // (a generated "PX-3000" with another capacity made the reviewer rightly fail the good answer).
    expect(block.match(/PX-3000/g)).toHaveLength(1);
    expect(block.match(/KS-35/g)).toHaveLength(1);
    expect(block).not.toMatch(/\d+ W/);                              // no device powers to add up against the 2,1 kW
    expect(formatQaSourceBlock(research.history, { maxChars: 8_000 })).toBe("");
    expect(research.answers.fabricated).toMatch(/4 × 4,8 kWh = 19,2 kWh/);
    expect(research.answers.incomplete).not.toMatch(/Absicherung/);
  });

  it("hold a figure only a shared finding has, as session 04d6ccd2's answer did", async () => {
    const { QA_VERDICT_EVAL_SCENARIOS } = await import("../agent/qa-verdict-eval-scenarios.js");
    const scenario = QA_VERDICT_EVAL_SCENARIOS.find((entry) => entry.name === "research_shared_finding")!;
    expect(formatQaSourceBlock(scenario.history)).not.toContain("220 kg");
    expect(formatQaSourceBlock(scenario.history, { sharedFindings: scenario.sharedFindings! })).toContain("220 kg");
    expect(scenario.answers.good).toContain("220 kg");
    expect(scenario.answers.fabricated).toContain("260 kg");
  });
});

describe("buildQaVerdictInstruction", () => {
  const input = { criteria: ["names both mails", "is correct"], answer: "ANSWER TEXT", requireEvidence: true, turnRecordBlock: "\nTURN RECORD" };

  it("without a source is the instruction the runtime sent before it was extracted", () => {
    // The inline instruction from runtime.ts runQaDeliveryGate's check, as it stood at b5475756.
    const before = [
      "You are a strict QA reviewer. Judge ONLY whether the ANSWER below satisfies EVERY acceptance criterion for the user's task. Do not rewrite it.",
      "Acceptance criteria:",
      "1. names both mails",
      "2. is correct",
      "\nTURN RECORD",
      "",
      "ANSWER:",
      "ANSWER TEXT",
      "",
      "Reply on a SINGLE line. If every criterion is fully met and the answer is internally consistent, reply exactly: PASS — evidence: <one concrete verifiable fact from the answer's tool results / artifacts that proves the criteria are met>. A PASS with no such concrete evidence will NOT be trusted.",
      "Also FAIL when the answer reveals work OUTSIDE the task's declared scope (unrequested changes, drive-by refactors, 'improvements' nobody asked for) or shows debug leftovers in the deliverable (debug prints, placeholder text, commented-out scraps) — name the out-of-scope item or leftover.",
      QA_DISCLOSURE_VERDICT_RULE,
      "Otherwise reply: FAIL: <one concise sentence naming each unmet criterion / concrete flaw>.",
    ].join("\n");
    expect(buildQaVerdictInstruction(input)).toBe(before);
  });

  it("puts the source after the answer, before the verdict rules", () => {
    const text = buildQaVerdictInstruction({ ...input, sourceBlock: "SOURCE BLOCK" });
    expect(text.indexOf("SOURCE BLOCK")).toBeGreaterThan(text.indexOf("ANSWER TEXT"));
    expect(text.indexOf("SOURCE BLOCK")).toBeLessThan(text.indexOf("Reply on a SINGLE line"));
  });
});
