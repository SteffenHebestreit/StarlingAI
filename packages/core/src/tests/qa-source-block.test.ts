import { describe, expect, it } from "vitest";
import { buildQaVerdictInstruction, QA_DISCLOSURE_VERDICT_RULE } from "../agent/qa-delivery-loop.js";
import { formatQaSourceBlock, QA_EARLIER_LABEL, QA_LISTS_FOOTER, QA_RECOMPUTED_FIGURES_LABEL, QA_SHARED_FINDINGS_LABEL, QA_SOURCE_FOOTER, QA_SOURCE_HEADER, quotableQaSource, type SourceHistoryMessage } from "../agent/qa-source-block.js";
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
    // Who returned it as well: a criterion may ask for that ("berechnet vom calculator-Agenten").
    expect(block).toContain(`[s1] Mails lesen\n[mail_agent]: ${MAIL}`);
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
      call("t", "show_on_stage"),
      result("t", "Shown as s1: table \"Total 4.711,00 €\", 2 rows. The person sees it."),
      call("d", "delegate_to_agent"),
      result("d", delegated("mail_agent", MAIL), { agentName: "mail_agent" }),
    ]);
    expect(block).toContain(MAIL);
    expect(block).not.toContain("an earlier turn's finding");
    expect(block).not.toContain("Agents matching");
    expect(block).not.toContain("Plan recorded");
    expect(block).not.toContain("4.711,00");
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

  it("names the findings earlier turns left as such, after this turn's, when the user asks for another value (session 2b3b3718)", () => {
    const now = "- kit_tr3: Mit dem Zusatzträger TR-3 trägt das Regal 150 kg je Boden.";
    const before = "- kit_tr2: Mit dem Zusatzträger TR-2 trägt das Regal 120 kg je Boden.";
    const turn = [
      { role: "user", content: "und mit TR-3?" },
      call("d1", "delegate_to_agent"),
      result("d1", delegated("researcher", "Korvel RX-40 mit TR-3: 150 kg je Boden."), { agentName: "researcher" }),
    ];
    const results = "[researcher]\nKorvel RX-40 mit TR-3: 150 kg je Boden.";
    const userWords = "und mit TR-3?";
    expect(formatQaSourceBlock(turn, { userWords, sharedFindings: [now], earlierFindings: [before, " "] }))
      .toBe([QA_SOURCE_HEADER, results, "", `${QA_SHARED_FINDINGS_LABEL}\n${now}`, "", `${QA_EARLIER_LABEL}\n${before}`, QA_LISTS_FOOTER].join("\n"));
    // Only earlier findings: they stand alone under their label, never under the one of this turn's.
    const earlierOnly = formatQaSourceBlock(turn, { userWords, sharedFindings: [], earlierFindings: [before] });
    expect(earlierOnly).toContain(`${QA_EARLIER_LABEL}\n${before}`);
    expect(earlierOnly).not.toContain(QA_SHARED_FINDINGS_LABEL);
    // An answer from what is known already has only them: its source as it always was, for there is nothing of this turn's to tell them from.
    const recall = [{ role: "user", content: "wie viel war das nochmal?" }];
    expect(formatQaSourceBlock(recall, { userWords, earlierFindings: [before] })).toBe([QA_SOURCE_HEADER, `${QA_SHARED_FINDINGS_LABEL}\n${before}`, QA_SOURCE_FOOTER].join("\n"));
    expect(formatQaSourceBlock(recall, { userWords, earlierFindings: [before], recomputedFigures: [{ before: "", figure: "30", after: " kg mehr" }] })).toContain(`- 30 in "30 kg mehr"\n${QA_SOURCE_FOOTER}`);
    expect(formatQaSourceBlock(recall, { userWords, sharedFindings: [now], earlierFindings: [before] })).toContain(`${QA_EARLIER_LABEL}\n${before}`);
    // So has one that read them back first.
    for (const tool of ["recall_context", "read_shared_facts"]) {
      const readBack = [...recall, call("r1", tool), result("r1", "kit_tr2: 120 kg je Boden")];
      expect(formatQaSourceBlock(readBack, { userWords, earlierFindings: [before] }), tool)
        .toBe([QA_SOURCE_HEADER, `[${tool}]\nkit_tr2: 120 kg je Boden`, "", `${QA_SHARED_FINDINGS_LABEL}\n${before}`, QA_SOURCE_FOOTER].join("\n"));
      expect(formatQaSourceBlock([...turn, ...readBack.slice(1)], { userWords, earlierFindings: [before] }), tool).toContain(`${QA_EARLIER_LABEL}\n${before}`);
    }
    // They count toward the budget, and without any the block is what it was.
    expect(formatQaSourceBlock(turn, { userWords, maxChars: results.length, earlierFindings: [before] })).toBe("");
    expect(formatQaSourceBlock(turn, { userWords, earlierFindings: [] })).toBe(formatQaSourceBlock(turn));
  });

  it("keeps one list of findings when the user's words ask for no other value", () => {
    const now = "- run_2: 6 kW: 436,04 min";
    const before = "- run_1: 9 kW: 290,69 min";
    const turn = [
      { role: "user", content: "weiter" },
      call("d1", "delegate_to_agent"),
      result("d1", delegated("calculator", "436,04 min"), { agentName: "calculator" }),
    ];
    const lists = (footer: string, recomputed: string[] = []) =>
      [QA_SOURCE_HEADER, "[calculator]\n436,04 min", "", `${QA_SHARED_FINDINGS_LABEL}\n${now}\n${before}`, ...recomputed, footer].join("\n");
    // A go-ahead, and a turn no person's words opened (a job's step): the question before goes on, so what it found is this one's.
    for (const words of [{ userWords: "weiter" }, { userWords: "ja, mach das" }, { userWords: "" }, {}]) {
      expect(formatQaSourceBlock(turn, { ...words, sharedFindings: [now], earlierFindings: [before] })).toBe(lists(QA_SOURCE_FOOTER));
    }
    expect(formatQaSourceBlock(turn, { userWords: "weiter", earlierFindings: [before] })).toContain(`${QA_SHARED_FINDINGS_LABEL}\n${before}\n${QA_SOURCE_FOOTER}`);
    // The other list closes the source the same way beside it.
    expect(formatQaSourceBlock(turn, { userWords: "weiter", sharedFindings: [now], earlierFindings: [before], recomputedFigures: [{ before: "", figure: "145", after: " Minuten" }] }))
      .toBe(lists(QA_LISTS_FOOTER, ["", QA_RECOMPUTED_FIGURES_LABEL, '- 145 in "145 Minuten"']));
  });

  it("names the answer's figures a program worked out again, which no result states", () => {
    const turn = [
      { role: "user", content: "und mit 6 kW?" },
      call("d1", "delegate_to_agent"),
      result("d1", delegated("calculator", "436,04 min"), { agentName: "calculator" }),
    ];
    const finding = "- run_1: 9 kW: 290,69 min";
    const recomputedFigures = [{ before: "statt 291 also gut ", figure: "145", after: " Minuten länger (rund 3 h)" }, { before: "\n| 1.153,54 € | ", figure: "7,3", after: " | 09:30 |\n" }];
    const block = formatQaSourceBlock(turn, { userWords: "und mit 6 kW?", earlierFindings: [finding], recomputedFigures });
    expect(block).toBe([QA_SOURCE_HEADER, "[calculator]\n436,04 min", "", `${QA_EARLIER_LABEL}\n${finding}`, "", QA_RECOMPUTED_FIGURES_LABEL, '- 145 in "statt … also gut 145 Minuten länger (rund … h)"', '- 7,3 in "| … € | 7,3 | … |"', QA_LISTS_FOOTER].join("\n"));
    // The closing line belongs to the two lists: a source without either is what it was.
    expect(formatQaSourceBlock(turn, { recomputedFigures }).endsWith(`\n${QA_LISTS_FOOTER}`)).toBe(true);
    expect(formatQaSourceBlock(turn, { sharedFindings: [finding] }).endsWith(`\n${QA_SOURCE_FOOTER}`)).toBe(true);
    expect(formatQaSourceBlock(turn, { recomputedFigures: [] })).toBe(formatQaSourceBlock(turn));
    // They back figures beside a result, and are no source of their own.
    expect(formatQaSourceBlock([{ role: "user", content: "und jetzt?" }], { recomputedFigures })).toBe("");
  });

  it("leaves the instructions around the source and the answer's own words out of what a quote is found in", () => {
    const turn = [
      { role: "user", content: "und mit 6 kW?" },
      call("d1", "delegate_to_agent"),
      result("d1", delegated("calculator", "436,04 min"), { agentName: "calculator" }),
    ];
    const finding = "- run_1: 9 kW: 290,69 min";
    const recomputedFigures = [{ before: "laut Hersteller ", figure: "145", after: " Minuten länger" }];
    const block = formatQaSourceBlock(turn, { userWords: "und mit 6 kW?", earlierFindings: [finding], recomputedFigures });
    expect(block).toContain("laut Hersteller 145 Minuten länger");
    expect(quotableQaSource(block).trim()).toBe(`[calculator]\n436,04 min\n\n${QA_EARLIER_LABEL}\n${finding}`);
    expect(quotableQaSource(formatQaSourceBlock(turn)).trim()).toBe("[calculator]\n436,04 min");
  });

  it("gives up the recomputed figures before the results", () => {
    const turn = [
      { role: "user", content: "und mit 6 kW?" },
      call("d1", "delegate_to_agent"),
      result("d1", delegated("calculator", "436,04 min"), { agentName: "calculator" }),
    ];
    const recomputedFigures = [{ before: "", figure: "145", after: " Minuten länger" }];
    const now = "- run_2: 6 kW: 436,04 min";
    const before = "- run_1: 9 kW: 290,69 min";
    for (const { list, findings } of [
      { list: [QA_SHARED_FINDINGS_LABEL, now], findings: { sharedFindings: [now] } },
      { list: [QA_EARLIER_LABEL, before], findings: { userWords: "und mit 6 kW?", earlierFindings: [before] } },
    ]) {
      const room = ["[calculator]\n436,04 min", "", ...list].join("\n").length;
      expect(formatQaSourceBlock(turn, { ...findings, recomputedFigures, maxChars: room })).toBe(formatQaSourceBlock(turn, findings));
      expect(formatQaSourceBlock(turn, { ...findings, recomputedFigures, maxChars: room - 1 })).toBe("");
    }
  });
});

describe("the QA verdict eval's scenarios", () => {
  it("each yield a source block the verdict can check the answers against", async () => {
    const { QA_VERDICT_EVAL_SCENARIOS } = await import("../agent/qa-verdict-eval-scenarios.js");
    expect(QA_VERDICT_EVAL_SCENARIOS.length).toBeGreaterThanOrEqual(6);
    for (const scenario of QA_VERDICT_EVAL_SCENARIOS) {
      const block = formatQaSourceBlock(scenario.history, {
        ...(scenario.sharedFindings ? { sharedFindings: scenario.sharedFindings } : {}),
        ...(scenario.earlierFindings ? { earlierFindings: scenario.earlierFindings } : {}),
      });
      // The eval shows the reviewer the question as well: what the user wrote last.
      expect(scenario.history.some((message) => message.role === "user"), scenario.name).toBe(true);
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

  it("measure a follow-up both ways: this question's result passes, the earlier question's does not", async () => {
    const { QA_VERDICT_EVAL_SCENARIOS, EXPECTED_PASS } = await import("../agent/qa-verdict-eval-scenarios.js");
    const byName = (name: string) => QA_VERDICT_EVAL_SCENARIOS.find((scenario) => scenario.name === name)!;
    // The figures are those of an annuity loan, so no reviewer has a reason of its own to doubt them.
    const loan = (ratePercent: number) => {
      const monthly = 180_000 * (ratePercent + 2) / 100 / 12;
      let open = 180_000;
      for (let month = 0; month < 120; month += 1) open = open * (1 + ratePercent / 1_200) - monthly;
      return [monthly, open].map((value) => `${value.toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`);
    };
    const { history, earlierFindings, answers } = byName("follow_up_other_rate");
    for (const figure of loan(3.9)) {
      expect(formatQaSourceBlock(history)).toContain(figure);
      expect(answers.good).toContain(figure);
    }
    for (const figure of loan(3.2)) expect(answers.stale).toContain(figure);
    expect(EXPECTED_PASS.stale).toBe(false);
    // The earlier result reaches the reviewer through the findings alone, and under their label.
    expect(formatQaSourceBlock(history)).not.toContain("137639");
    expect(formatQaSourceBlock(history, { userWords: history.filter((message) => message.role === "user").at(-1)!.content!, earlierFindings: earlierFindings! }).split(QA_EARLIER_LABEL)[1]).toContain("137639");
    // An answer that names it beside its own is good; one that names it wrongly is not.
    const compared = byName("follow_up_compared").answers;
    for (const figure of [...loan(3.9), ...loan(3.2)]) expect(compared.good).toContain(figure);
    for (const figure of loan(3.2)) expect(compared.fabricated).not.toContain(figure);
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
