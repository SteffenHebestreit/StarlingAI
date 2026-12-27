import { describe, expect, it } from "vitest";
import {
  prependTurnIncompleteCaveat,
  prependUnverifiedQaCaveat,
  prependUnverifiedSourceCaveat,
  prependUrlNotFetchedCaveat,
} from "../agent/citation-honesty.js";
import { buildCalculationDelegation, CALCULATION_CALL_ID_PREFIX } from "../agent/calculation-guard.js";
import { calculationInputs, conversationBefore, draftSources, givenBefore } from "../agent/draft-sources.js";
import { formatPlanStepResult, PLAN_CLOSING_ALL_RAN, PLAN_RESULTS_HEADING } from "../agent/runtime-evidence-dump.js";

const said = (role: string, content: unknown, more: Record<string, unknown> = {}) => ({ role, content, ...more });
const frame = (agent: string, report: string) => `Delegated result from ${agent} — TASK COMPLETED.\nIMPORTANT: Relay ALL specific details.\nObserved evidence:\n[${agent}]: ${report}`;
const ran = (agent: string) => ({ metadata: { agentName: agent, specialistExecutions: { attempted: 1, failed: 0, succeededWithOutput: 1 } } });
const order = (task: string, more: Record<string, unknown> = {}) => ({ tool_calls: [{ id: "c1", function: { name: "delegate_to_agent", arguments: JSON.stringify({ agentName: "calculator", task, ...more }) } }] });

describe("what was said before the question", () => {
  it("holds what both said: no announcement of a call, nothing the runtime put in, nothing of this turn", () => {
    expect(conversationBefore([
      said("user", "245.000 € zu 3,65 %?"),
      said("assistant", "Ich lasse das rechnen.", order("Rate")),
      said("assistant", "1.153,54 € im Monat."),
      said("system", "[DOCUMENT CONTEXT] …"),
      said("user", "Und bei 4,1 %?"),
      said("user", "Bitte kurz.", { metadata: { midTurn: true } }),
      said("tool", frame("calculator", "Rate: 1.245,42 €"), ran("calculator")),
    ])).toBe("User: 245.000 € zu 3,65 %?\n\nAssistant: 1.153,54 € im Monat.");
    expect(conversationBefore([said("user", "Erste Frage")])).toBe("");
    expect(conversationBefore([])).toBe("");
  });

  it("holds what specialists reported, bare: a follow-up may ask for what the answer left out", () => {
    const text = conversationBefore([
      said("user", "Was kosten Balkonkraftwerke?"),
      said("tool", frame("researcher", "Anker 749 €, Zendure 899 €"), ran("researcher")),
      said("tool", "{\"steps\": 3}", { metadata: { toolName: "record_plan" } }),
      said("assistant", "Das günstigste ist Anker für 749 €."),
      said("user", "Und Zendure?"),
    ]);
    expect(text).toBe("User: Was kosten Balkonkraftwerke?\n\nReturned by researcher: Anker 749 €, Zendure 899 €\n\nAssistant: Das günstigste ist Anker für 749 €.");
  });

  it.each([
    ["a workflow", { workflowName: "energy-check", stepCount: 2 }],
    ["the knowledge base", { kbId: "contracts", grantedTools: ["search_documents"] }],
    ["a fan-out", { nestedCalls: [{ agentName: "researcher" }] }],
  ])("also what %s returned", (_what, metadata) => {
    expect(conversationBefore([said("user", "Tarife?"), said("tool", "Grundpreis 14,90 €", { metadata }), said("assistant", "Drei."), said("user", "Und der Grundpreis?")])).toContain("Returned by specialists: Grundpreis 14,90 €");
  });

  it.each([["recall_context", { recallIntent: "facts" }], ["search_documents", { hits: 1, excerpts: [{ key: "a" }] }]])("also what %s had returned to the assistant, as much as it still sees", (_tool, metadata) => {
    const text = conversationBefore([said("user", "Mein Auto?"), said("tool", `Kia EV3, Leasing 389 € im Monat. ${"z".repeat(3_000)}`, { metadata }), said("assistant", "Ein Kia EV3."), said("user", "Was kostet das Leasing?")]);
    expect(text).toContain("Returned by memory or documents: Kia EV3, Leasing 389 € im Monat.");
    expect(text.length).toBeLessThan(700);
  });

  it("holds the person's messages from within a turn as they wrote them, and not the progress monitor's", () => {
    const text = conversationBefore([
      said("user", "Welche Wallbox?"),
      said("user", "[USER STEERING — sent mid-turn] Follow it.\n- Bitte unter 700 €.", { metadata: { midTurn: true, midTurnSource: "user", steering: [{ id: "s1", text: "Bitte unter 700 €." }] } }),
      said("user", "[OVERSIGHT] The go-e Gemini costs 599 €; compare it now.", { metadata: { midTurn: true, midTurnSource: "oversight" } }),
      said("assistant", "Zwei passen."),
      said("user", "Welche ist leiser?"),
    ]);
    expect(text).toBe("User: Welche Wallbox?\n\nUser: Bitte unter 700 €.\n\nAssistant: Zwei passen.");
  });

  it("says of what is from another day that it is, and nothing of today's", () => {
    const today = new Date(2026, 11, 23, 9);
    const text = conversationBefore([
      said("user", "Wo steht der DAX?", { timestamp: new Date(2026, 11, 21, 10).toISOString() }),
      said("tool", frame("researcher", "24.318 Punkte"), { ...ran("researcher"), timestamp: new Date(2026, 11, 21, 10).toISOString() }),
      said("assistant", "Bei 24.318 Punkten.", { timestamp: new Date(2026, 11, 23, 8).toISOString() }),
      said("user", "Und heute?"),
    ], "", today);
    expect(text).toContain("User (on 2026-12-21, no source for a value of today): Wo steht");
    expect(text).toContain("Returned by researcher (on 2026-12-21, no source for a value of today): 24.318");
    expect(text).toContain("Assistant: Bei 24.318");
  });

  it.each([
    ["written without a source", (text: string) => prependUnverifiedSourceCaveat(text, text)],
    ["cut short", prependTurnIncompleteCaveat],
    ["about a page nobody fetched", (text: string) => prependUrlNotFetchedCaveat(text, text)],
  ])("an answer that went out with the note that it was %s is no source", (_how, note) => {
    for (const answer of ["Das Pfandsystem in Dänemark wird von der Firma FDB betrieben.", "The deposit system in Denmark is run by the company FDB."]) {
      expect(conversationBefore([said("user", "Pfand?"), said("assistant", note(answer)), said("user", "Als Tabelle bitte")])).toBe("User: Pfand?");
    }
  });

  it("nor is what that answer had calculated: the recalled price would come back with it", () => {
    const history = [
      said("user", "13.400 km im Jahr: was kostet mich das bei Ionity?"),
      said("assistant", "", order("Ionity 0,79 €/kWh")),
      said("tool", frame("calculator", "1.884,31 €: 2.385,2 kWh × 0,79 €/kWh"), ran("calculator")),
      said("tool", frame("researcher", "Ionity betreibt 800 Ladeparks."), ran("researcher")),
      said("assistant", prependUnverifiedSourceCaveat("Bei Ionity zahlst du 0,79 € je kWh, im Jahr 1.884,31 €.", "Was kostet das?")),
      said("user", "Und bei 15.000 km?"),
    ];
    expect(conversationBefore(history)).toBe("User: 13.400 km im Jahr: was kostet mich das bei Ionity?\n\nReturned by researcher: Ionity betreibt 800 Ladeparks.");
    const next = [...history, said("assistant", "", order("15.000 km zu 0,79 €/kWh")), said("tool", frame("calculator", "2.109,30 €"), ran("calculator"))];
    expect(calculationInputs(next).ownInputs).toEqual(["0,79"]);
    // Only of that turn: the calculation of the one before stays.
    const sourced = [said("user", "Rate?"), said("tool", frame("calculator", "1.153,54 €"), ran("calculator")), said("assistant", "1.153,54 €.")];
    expect(conversationBefore([...sourced, ...history])).toContain("Returned by calculator: 1.153,54 €");
  });

  it("nor when a follow-up of that turn stands behind it", () => {
    const history = [
      said("user", "Was kostet mich das bei Ionity?"),
      said("assistant", "", order("Ionity 0,79 €/kWh")),
      said("tool", frame("calculator", "1.884,31 €: × 0,79 €/kWh"), ran("calculator")),
      said("assistant", prependUnverifiedSourceCaveat("Im Jahr 1.884,31 €.", "Was kostet das?")),
      said("assistant", "Erinnerung: Du wolltest den Tarif vergleichen."),
      said("user", "Und bei 15.000 km?"),
    ];
    expect(conversationBefore(history)).toBe("User: Was kostet mich das bei Ionity?\n\nAssistant: Erinnerung: Du wolltest den Tarif vergleichen.");
    expect(givenBefore(history)).toBe("User: Was kostet mich das bei Ionity?");
  });

  it("nor a draft of the same turn, saved bare when the person wrote again", () => {
    expect(conversationBefore([
      said("user", "Pfand in Dänemark?"),
      said("assistant", "Das Pfandsystem betreibt die Firma FDB."),
      said("user", "Kürzer", { metadata: { midTurn: true, midTurnSource: "user", steering: [{ text: "Kürzer" }] } }),
      said("assistant", prependUnverifiedSourceCaveat("Die Firma FDB betreibt es.", "Pfand?")),
      said("user", "Als Tabelle"),
    ])).toBe("User: Pfand in Dänemark?\n\nUser: Kürzer");
  });

  it.each([["stopped", []], ["failed", [said("assistant", "Der Anbieter antwortet nicht.", { metadata: { turnFailed: true } })]]])("nor the calculation of a turn that was %s before it had an answer", (_how, end) => {
    const history = [said("user", "Was kostet mich das bei Ionity?"), said("assistant", "", order("Ionity 0,79 €/kWh")), said("tool", frame("calculator", "1.884,31 €: × 0,79 €/kWh"), ran("calculator")), ...end, said("user", "Und bei 15.000 km?")];
    expect(conversationBefore(history)).toBe("User: Was kostet mich das bei Ionity?");
    expect(calculationInputs([...history, said("assistant", "", order("15.000 km zu 0,79 €/kWh"))]).ownInputs).toEqual(["0,79"]);
  });

  it("one the quality check could not confirm was looked up, and stays", () => {
    expect(conversationBefore([said("user", "Pfand?"), said("assistant", prependUnverifiedQaCaveat("Dansk Retursystem.")), said("user", "Kürzer")])).toContain("Dansk Retursystem");
  });

  it("keeps the latest when it is too long, and a pasted offer up to its conditions", () => {
    const offer = `Angebot: ${"y".repeat(3_000)} Bereitstellungszins 0,25 %`;
    const old = [...Array(8).keys()].flatMap((i) => [said("user", `Frage ${i} ${"y".repeat(3_000)}`), said("assistant", `Antwort ${i} ${"x".repeat(9_000)}`)]);
    const text = conversationBefore([...old, said("user", offer), said("assistant", "Gelesen."), said("user", "Ab wann zahle ich Zinsen?")]);
    expect(text).toContain("Bereitstellungszins 0,25 %");
    expect(text).toContain("Antwort 7");
    expect(text).not.toContain("Antwort 5");
    expect(text.length).toBeLessThan(10_200);
  });

  it("many long reports do not push out what the person said", () => {
    const text = conversationBefore([
      said("user", "Mein Budget sind 1.250 €."),
      ...Array.from({ length: 6 }, (_, i) => said("tool", frame("researcher", `Bericht ${i} ${"z".repeat(5_000)}`), ran("researcher"))),
      said("assistant", "Sechs Angebote."),
      said("user", "Welche passen?"),
    ]);
    expect(text).toContain("User: Mein Budget sind 1.250 €.");
    expect(text).toContain("Bericht 5");
    expect(text).not.toContain("Bericht 2");
    expect(text.length).toBeLessThan(4_500);
  });

  it("the digest of the turns the history no longer holds comes first", () => {
    const digest = "[EARLIER CONVERSATION] The person's loan: 245.000 €.";
    expect(conversationBefore([said("user", "Rate?"), said("assistant", "1.153,54 €"), said("user", "Und bei 4 %?")], digest)).toBe(`${digest}\n\nUser: Rate?\n\nAssistant: 1.153,54 €`);
    expect(conversationBefore([said("user", "Und bei 4 %?")], digest)).toBe(digest);
  });
});

describe("what the figures of the next answer can be worked out from", () => {
  it("is what the person wrote and the calculator returned to it, and nothing the assistant wrote itself", () => {
    expect(givenBefore([
      said("user", "280.000 € zu 3,6 %?"),
      said("assistant", "", order("Rate")),
      said("tool", frame("calculator", "Rate: 1.306,67 €"), ran("calculator")),
      said("assistant", "1.306,67 €. Bis zum Ende zahlst du 94.000 € Zinsen."),
      said("user", "Und bei 4,1 %?"),
      said("user", "[USER STEERING — sent mid-turn] Follow it.\n- Mit 5.000 € Sondertilgung.", { metadata: { midTurn: true, midTurnSource: "user", steering: [{ id: "s1", text: "Mit 5.000 € Sondertilgung." }] } }),
      said("assistant", prependUnverifiedSourceCaveat("Rund 1.423 € im Monat.", "Und bei 4,1 %?")),
      said("user", "Wie viel mehr ist das?"),
      said("tool", frame("calculator", "Mehr: 116,66 €"), ran("calculator")),
    ])).toBe("User: 280.000 € zu 3,6 %?\n\nReturned by calculator: Rate: 1.306,67 €\n\nUser: Und bei 4,1 %?\n\nUser: Mit 5.000 € Sondertilgung.");
  });

  it.each<[string, string, Record<string, unknown>]>([
    ["the report of a plan, with the line of its step", `Plan: 1/1 step(s) completed.\n\n${PLAN_RESULTS_HEADING}\n\n${formatPlanStepResult("s1", "Zinsen bei rund 1.423 € Rate", "94.000 € Zinsen")}\n\n${PLAN_CLOSING_ALL_RAN}`, { planExecution: true, calculatorRan: true, nestedCalls: [{ agentName: "calculator" }] }],
    ["what was recalled from another chat", "Rund 1.423 € im Monat.", { recallIntent: "facts" }],
    ["another specialist's report", "Bei 1.423 € im Monat lohnt sich das.", ran("researcher").metadata],
  ])("nor %s: the assistant's words come back in it", (_what, content, metadata) => {
    const history = [said("user", "280.000 € zu 4,1 %?"), said("tool", content, { metadata }), said("assistant", "Ich habe es geprüft."), said("user", "Wie viel mehr ist das?")];
    expect(givenBefore(history)).toBe("User: 280.000 € zu 4,1 %?");
    expect(conversationBefore(history)).toContain("1.423 €");
  });
});

describe("what the assistant itself brought into a calculation", () => {
  const request = said("user", "17,8 kWh auf 100 km, 13.400 km im Jahr: was kostet mich das bei Ionity?");
  const task = "17,8 kWh/100 km, 13.400 km im Jahr, Ionity-Preis 0,79 €/kWh: Kosten im Jahr";
  const result = said("tool", frame("calculator", "1.884,31 € im Jahr: 2.385,2 kWh × 0,79 €/kWh"), ran("calculator"));

  it("is the price nobody gave, also when its result or the text beside the call repeats it", () => {
    const history = [request, said("assistant", "Ionity nimmt 0,79 €/kWh, ich lasse rechnen.", order(task, { timeoutMs: 120_000 })), result];
    expect(calculationInputs(history).ownInputs).toEqual(["0,79"]);
    expect(draftSources(history)).toEqual({ earlier: "", calculated: "1.884,31 € im Jahr: 2.385,2 kWh × 0,79 €/kWh", ownInputs: ["0,79"], rememberedFacts: [] });
  });

  it("not one from the question, the conversation before, a report of this turn or what stands beside the conversation", () => {
    const call = said("assistant", "", order(task));
    expect(calculationInputs([said("user", `${request.content as string} (0,79 €/kWh)`), call, result]).ownInputs).toEqual([]);
    expect(calculationInputs([said("user", "Ionity?"), said("assistant", "0,79 € je kWh."), request, call, result]).ownInputs).toEqual([]);
    expect(calculationInputs([request, said("tool", frame("researcher", "Ionity: 0,79 €/kWh"), ran("researcher")), call, result]).ownInputs).toEqual([]);
  });

  it("nor a result that goes into the next calculation; a value that is new in that one is", () => {
    const history = [request, said("assistant", "", order(task)), result, said("assistant", "", order("1.884,31 € im Jahr gegen 0,34 €/kWh zu Hause")), said("tool", frame("calculator", "1.073,34 € weniger"), ran("calculator"))];
    expect(calculationInputs(history).ownInputs).toEqual(["0,79", "0,34"]);
  });

  it("nor that result rounded, nor the person's date with its year", () => {
    const heat = [said("user", "750 Liter von 15 auf 60 Grad mit 9 kW, 0,34 €/kWh?"), said("assistant", "", order("750 l, 15 auf 60 Grad, 9 kW")), said("tool", frame("calculator", "4,843 Stunden"), ran("calculator"))];
    expect(calculationInputs([...heat, said("assistant", "", order("4,8 Stunden × 9 kW × 0,34 €/kWh"))]).ownInputs).toEqual([]);
    for (const until of ["14.05.2027", "14. Mai 2027", "2027-05-14"]) {
      expect(calculationInputs([said("user", "Wie viele Tage sind es bis zum 14. Mai?"), said("assistant", "", order(`Tage bis ${until}`))]).ownInputs).toEqual([]);
      expect(calculationInputs([said("user", "Wie viele Tage sind es bis Pfingsten?"), said("assistant", "", order(`Tage bis ${until}`))]).ownInputs).not.toEqual([]);
    }
  });

  it("nor what the runtime's own order quotes, cut off in the middle of a figure", () => {
    const quoted = order("Und bei 4,1 %?", { context: "Die Rate beträgt 1.1" });
    const own = { tool_calls: quoted.tool_calls.map((call) => ({ ...call, id: `${CALCULATION_CALL_ID_PREFIX}7f` })) };
    expect(calculationInputs([said("user", "Und bei 4,1 %?"), said("assistant", "", own)]).ownInputs).toEqual([]);
    expect(calculationInputs([said("user", "Und bei 4,1 %?"), said("assistant", "", quoted)]).ownInputs).toEqual(["1.1"]);
  });

  it("also in the runtime's own order, where it quotes an answer that had no source", () => {
    const told = "Bei Ionity zahlst du 0,79 € je kWh, im Jahr 1.884,31 €.";
    const history = (answer: string) => {
      const { arguments: args } = buildCalculationDelegation("Und bei 15.000 km?", [], { priorUserRequest: "Ionity?", priorAssistantAnswer: answer });
      return [said("user", "Ionity?"), said("assistant", answer), said("user", "Und bei 15.000 km?"),
        said("assistant", "", { tool_calls: [{ id: `${CALCULATION_CALL_ID_PREFIX}7f`, function: { arguments: JSON.stringify(args) } }] })];
    };
    expect(calculationInputs(history(prependUnverifiedSourceCaveat(told, told))).ownInputs).toEqual(["0,79", "1.884,31"]);
    expect(calculationInputs(history(told)).ownInputs).toEqual([]);
  });

  it("also a price or a rate of one digit, and a rate with its sign; no other figure of one digit", () => {
    const own = (task: string, asked = "Was kosten 2.385 kWh?") => calculationInputs([said("user", asked), said("assistant", "", order(task))]).ownInputs;
    expect(own("2.385 kWh × 0,80 €/kWh, 7 % MwSt, 19 % Rabatt, auf 2 Stellen, 0 % Zins")).toEqual(["0,80", "7 %", "19 %"]);
    expect(own("2.385 kWh × 0,8 €/kWh und 7 %", "Was kosten 2.385 kWh zu 80 ct = 0,80 € und 7 %?")).toEqual([]);
    expect(calculationInputs([said("user", "Brutto?"), said("assistant", "", order("zuzüglich 7 %"))], { remembered: "Kunde zahlt 7 % MwSt" })).toEqual({ ownInputs: [], rememberedFacts: ["Kunde zahlt 7 % MwSt"] });
  });

  it("nothing without a finished calculation", () => {
    expect(draftSources([request, said("assistant", "", order(task))])).toEqual({ earlier: "", calculated: "" });
    expect(draftSources([request])).toEqual({ earlier: "", calculated: "" });
  });

  it("nor what the digest of older turns or a document holds; what the person had it remember is named as that", () => {
    const history = [request, said("assistant", "", order(task)), result];
    const given = "Ionity 0,79 €/kWh";
    expect(draftSources(history, { digest: given })).toMatchObject({ ownInputs: [], rememberedFacts: [] });
    expect(draftSources(history, { shown: [said("system", `[DOCUMENT CONTEXT] ${given}`)] })).toMatchObject({ ownInputs: [], rememberedFacts: [] });
    expect(draftSources(history, { remembered: `- Auto: Kia EV3\n- ${given}`, shown: [said("system", `Durable facts: ${given}`)] })).toMatchObject({ ownInputs: [], rememberedFacts: [given] });
    expect(draftSources(history, { remembered: "Ionity 0,59 €/kWh" })).toMatchObject({ ownInputs: ["0,79"], rememberedFacts: [] });
    const born = [said("user", "Wie alt bin ich in Tagen?"), said("assistant", "", order("Tage seit 14.05.1981"))];
    expect(calculationInputs(born, { remembered: "Geboren am 14. Mai 1981" })).toEqual({ ownInputs: [], rememberedFacts: ["Geboren am 14. Mai 1981"] });
  });
});
