import { describe, expect, it, vi } from "vitest";
import { ORIGINS_SYSTEM, RECHECK_SYSTEM, recheckFigures } from "../agent/calculation-recheck.js";
import { FigureLedger, statedNumber } from "../agent/figure-ledger.js";
import type { ChatProvider } from "../providers/index.js";
import type { LLMMessage } from "../providers/lmstudio.js";

/**
 * Figures a model adds from its head to an answer that rests on a calculation: one short function works
 * them out, the calculation service runs it, and the code compares.
 */
const REQUEST = "Ich nehme 280.000 Euro Kredit zu 3,6 % Sollzins und 2 % Anfangstilgung. Wie hoch sind Rate und Restschuld nach 10 Jahren?";
const KNOWN = "Rate: 1.306,67 € im Monat. Restschuld nach 10 Jahren: 212.713,33 €.";
const code = (body: string) => `\`\`\`python\ndef calculate():\n    ${body}\n\`\`\``;

/** One look per entry: what the model writes, and what the service says when it runs it. `given` are the marks
 *  the model takes for examples or facts when it is asked where the figures come from. */
async function recheck(answer: string, looks: Array<{ reply: string; said?: string }>, extra: { given?: string[] } = {}) {
  const ledger = new FigureLedger();
  ledger.receive(REQUEST);
  ledger.calculated(KNOWN);
  const asked: LLMMessage[][] = [];
  const origins: string[] = [];
  const complete = vi.fn(async (messages: LLMMessage[]) => {
    const origin = messages[0]!.content === ORIGINS_SYSTEM;
    if (origin) origins.push(messages[1]!.content as string);
    else asked.push([...messages]);
    return { content: origin ? `F0: from the question\n${(extra.given ?? []).map((id) => (id.includes(":") ? id : `${id}: given`)).join("\n")}` : looks[asked.length - 1]?.reply ?? "", tool_calls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" };
  });
  const ran: string[] = [];
  const run = vi.fn(async (program: string) => { ran.push(program); return looks[ran.length - 1]?.said ?? "Error: nothing"; });
  const outcome = await recheckFigures({ complete } as unknown as ChatProvider, run, { request: REQUEST, answer, known: KNOWN, ledger });
  return { outcome, asked, ran, origins };
}
const result = (values: Record<string, unknown>) => `result: ${JSON.stringify(values, null, 1)}\ncheck: none was written`;

describe("figures beside a calculation", () => {
  it("a right one stays, however it is rounded; the model works it out without seeing it", async () => {
    const answer = "Die Rate beträgt 1.306,67 €. Getilgt sind dann rund 67.287 €, und am Anfang sind gut 64 % der Rate Zinsen.";
    const { outcome, asked, ran, origins } = await recheck(answer, [{ reply: code("return {'F1': 280000 - 212713.33, 'F2': 840 / 1306.67 * 100}"), said: result({ F1: 67286.67, F2: 64.2855 }) }]);
    expect(outcome).toEqual({ confirmed: 2, assumed: [], left: [], wrong: [] });
    expect(origins[0]).toContain("Getilgt sind dann rund ⟦F1: 67.287⟧ €, und am Anfang sind gut ⟦F2: 64⟧ % der Rate");
    expect(asked).toHaveLength(1);
    expect(asked[0]![0]!.content).toBe(RECHECK_SYSTEM);
    expect(asked[0]![1]!.content).toContain("Die Rate beträgt 1.306,67 €. Getilgt sind dann rund ⟦F1: ?⟧ €, und am Anfang sind gut ⟦F2: ?⟧ % der Rate");
    expect(asked[0]![1]!.content).toContain(KNOWN);
    expect(ran[0]).toBe("def calculate():\n    return {'F1': 280000 - 212713.33, 'F2': 840 / 1306.67 * 100}\n");
  });

  it("a wrong one is left, with the value two functions came to; neither saw it", async () => {
    const { outcome, asked } = await recheck("Getilgt: **69.248 €**.\n\n| getilgt | 69.248 € |", [
      { reply: code("return {'F1': round(280000 - 212713.33, 1), 'F2': 280000 - 212713.33}"), said: result({ F1: 67286.7, F2: 67286.67 }) },
      { reply: code("return {'F1': 280000 - 212713.33, 'F2': 280000 - 212713.33}"), said: result({ F1: 67286.67, F2: 67286.67 }) },
    ]);
    expect(outcome).toEqual({ confirmed: 0, assumed: [], left: ["69.248", "69.248"], wrong: [{ figure: "69.248", value: 67286.67 }, { figure: "69.248", value: 67286.67 }] });
    expect(asked[1]![1]!.content).toContain("Getilgt: **⟦F1: ?⟧ €**.\n\n| getilgt | ⟦F2: ?⟧ € |");
    expect(JSON.stringify(asked)).not.toMatch(/69\.248|67286/);
  });

  it("the function was wrong: the second look confirms the figure", async () => {
    const { outcome } = await recheck("Das sind 156.800 € in zehn Jahren.", [
      { reply: code("return {'F1': 1306.67 * 100}"), said: result({ F1: 130667 }) },
      { reply: code("return {'F1': 1306.67 * 120}"), said: result({ F1: 156800.4 }) },
    ]);
    expect(outcome).toMatchObject({ confirmed: 1, left: [], wrong: [] });
  });

  it("two functions that differ prove nothing about the figure", async () => {
    const { outcome } = await recheck("Getilgt sind 69.248 €.", [
      { reply: code("return {'F1': 280000 - 212713.33}"), said: result({ F1: 67286.67 }) },
      { reply: code("return {'F1': 280000 - 213000.5}"), said: result({ F1: 66999.5 }) },
    ]);
    expect(outcome).toEqual({ confirmed: 0, assumed: [], left: ["69.248"], wrong: [] });
  });

  it("a Decimal and a Fraction are numbers", async () => {
    const { outcome } = await recheck("Getilgt sind 67.287 €, also 24 %.", [{ reply: code("return {'F1': a - b, 'F2': Fraction(a, b) * 100}"), said: result({ F1: "67286.67", F2: { exact: "6728667/280000", decimal: 24.031 } }) }]);
    expect(outcome).toMatchObject({ confirmed: 2, left: [] });
  });

  it("a number the calculation returned may be taken over as it is", async () => {
    const taken = { reply: code("return {'F1': 212713.33}"), said: result({ F1: 212713.33 }) };
    const { outcome } = await recheck("Offen sind dann noch 212.731 €.", [taken, taken]);
    expect(outcome).toMatchObject({ left: ["212.731"], wrong: [{ figure: "212.731", value: 212713.33 }] });
  });

  it("a value far from the stated one is no correction, and neither is one of the other sign", async () => {
    const month = { reply: code("return {'F1': 280000 * 5.6 / 1200}"), said: result({ F1: 1306.67 }) };
    expect((await recheck("Das sind 15.680 € im Jahr.", [month, month])).outcome).toMatchObject({ left: ["15.680"], wrong: [] });
    const loss = { reply: code("return {'F1': a - b}"), said: result({ F1: -1250 }) };
    expect((await recheck("Es bleibt ein Gewinn von 1.250 €.", [loss, loss])).outcome).toMatchObject({ confirmed: 0, left: ["1.250"], wrong: [] });
  });

  it.each([
    ["returned as it is", "return {'F1': 59000}", 59000],
    ["behind a name", "paid = 58765\n    return {'F1': paid}", 58765],
    ["with its digits grouped", "paid = 59_123\n    return {'F1': paid}", 59123],
    ["of two digits, by its key", "r = {}\n    r['F1'] = 77\n    return r", 77],
    ["a percentage as its fraction", "share = 0.6841\n    return {'F1': share * 100}", 68.41],
    ["a date", "last = date(2036, 12, 1)\n    return {'F1': last.isoformat()}", "2036-12-01"],
    ["a date as text", "return {'F1': '2036-12-01'}", "2036-12-01"],
    ["a month", "last = date(2036, 12, 1)\n    return {'F1': last.strftime('%Y-%m')}", "2036-12"],
    ["a time", "return {'F1': \"4:51\"}", "4:51"],
  ])("what the model worked out in its head is no result: %s", async (_how, body, value) => {
    const answer = typeof value === "number" ? `Das sind rund ${value.toLocaleString("de-DE")} €.`
      : value.length === 7 ? "Die letzte Rate ist im Dezember 2036 fällig." : value.includes("-") ? "Die letzte Rate ist am 01.12.2036 fällig." : "Das dauert 4 Stunden 51 Minuten.";
    const head = { reply: code(body), said: result({ F1: value }) };
    const { outcome } = await recheck(answer, [head, head]);
    expect(outcome).toMatchObject({ confirmed: 0, assumed: [], wrong: [] });
    expect(outcome?.left).toHaveLength(1);
  });

  it("the results the model notes beside its program are no such numbers", async () => {
    const { outcome, asked } = await recheck("Das macht 1.752 € im Jahr.", [{ reply: code("cost = 5840 * 30 / 100  # 1752 €\n    return {'F1': cost}"), said: result({ F1: 1752 }) }]);
    expect(outcome).toMatchObject({ confirmed: 1, left: [] });
    expect(asked).toHaveLength(1);
  });

  it("an example is shown to the first function, for what follows from it, and to the second no more", async () => {
    const { outcome, asked } = await recheck("Bei 30 ct sind das 1.752 €.", [
      { reply: code("return {'F1': 'given', 'F2': 5840 * 30 / 100}"), said: result({ F1: "given", F2: 1752 }) },
      { reply: code("return {'F1': None}"), said: result({ F1: null }) },
    ], { given: ["F1"] });
    expect(outcome).toEqual({ confirmed: 1, assumed: ["30"], left: [], wrong: [] });
    expect(asked[0]![1]!.content).toContain("Bei ⟦F1: 30⟧ ct sind das ⟦F2: ?⟧ €.");
    // The 30 could be made of the 1.752 again.
    expect(asked[1]![1]!.content).toContain("Bei ⟦F1: ?⟧ ct sind das ⟦F2: ?⟧ €.");
    expect(asked[1]![1]!.content).toContain("This is about F1;");
  });

  it("called an example, a result is worked out all the same", async () => {
    const taken = { reply: code("return {'F1': 'given', 'F2': 'given'}"), said: result({ F1: "given", F2: "given" }) };
    const { outcome } = await recheck("Bei 30 ct sind das 175,20 €.", [taken, { reply: code("return {'F1': None, 'F2': 5840 * 0.3}"), said: result({ F1: null, F2: 1752 }) }], { given: ["F1", "F2"] });
    expect(outcome).toEqual({ confirmed: 0, assumed: ["30"], left: ["175,20"], wrong: [] });
    const right = await recheck("Bei 30 ct sind das 1.752 €.", [taken, { reply: code("return {'F1': 30, 'F2': 5840 * 0.3}"), said: result({ F1: 30, F2: 1752 }) }], { given: ["F1", "F2"] });
    expect(right.outcome).toEqual({ confirmed: 1, assumed: ["30"], left: [], wrong: [] });
  });

  it("what follows from an example that is none is not worked out either", async () => {
    const { outcome } = await recheck("Am Anfang zahlen Sie 850 € Zinsen im Monat, das sind 10.200 € im Jahr.", [
      { reply: code("return {'F1': 280000 * 0.036 / 12, 'F2': 850 * 12}"), said: result({ F1: 840, F2: 10200 }) },
      { reply: code("return {'F1': 280000 * 0.036 / 12}"), said: result({ F1: 840 }) },
    ], { given: ["F1"] });
    expect(outcome).toEqual({ confirmed: 0, assumed: [], left: ["850", "10.200"], wrong: [{ figure: "850", value: 840 }] });
  });

  it("a line that says how a figure follows does not call it given", async () => {
    const price = { reply: code("return {'F1': 'given', 'F2': None}"), said: result({ F1: "given", F2: null }) };
    const { outcome, asked } = await recheck("Bei 30 ct kostet das 175,20 €.", [price, price], { given: ["F1", "F2: given kWh times F1"] });
    expect(asked[0]![1]!.content).toContain("Bei ⟦F1: 30⟧ ct kostet das ⟦F2: ?⟧ €.");
    expect(outcome).toEqual({ confirmed: 0, assumed: ["30"], left: ["175,20"], wrong: [] });
  });

  it.each([
    ["the first function works out another value", result({ F1: 67286.67 }), result({ F1: null })],
    ["the first function fails", "Error: No result. NameError: x", result({ F1: null })],
    ["the second function fails", result({ F1: "given" }), "Error: No result. NameError: x"],
    ["the second function leaves it out", result({ F1: "given" }), result({})],
    ["the second function works it out to another value", result({ F1: "given" }), result({ F1: 67286.67 })],
  ])("no example, when %s", async (_how, one, two) => {
    const look = (said: string) => ({ reply: code("return {'F1': a - b}"), said });
    const { outcome } = await recheck("Getilgt sind 95.000 €.", [look(one), look(two)], { given: ["F1"] });
    expect(outcome).toEqual({ confirmed: 0, assumed: [], left: ["95.000"], wrong: [] });
  });

  it("nor is one the model puts another number for, worked out in its head", async () => {
    const looks = [{ reply: code("return {'F1': 'given'}"), said: result({ F1: "given" }) }, { reply: code("return {'F1': 67286.67}"), said: result({ F1: 67286.67 }) }];
    expect((await recheck("Getilgt sind 95.000 €.", looks, { given: ["F1"] })).outcome).toMatchObject({ assumed: [], left: ["95.000"] });
  });

  it("nor is one only the functions call so", async () => {
    const given = { reply: code("return {'F1': 'given'}"), said: result({ F1: "given" }) };
    expect((await recheck("Getilgt sind 95.000 €.", [given, given])).outcome).toMatchObject({ assumed: [], left: ["95.000"] });
  });

  it("wrong figures that agree with each other do not confirm each other", async () => {
    // 840 and 10.080 are right. Seeing the 850, the function made 10.200 of it, and the 850 of that.
    const { outcome, asked } = await recheck("Am Anfang zahlen Sie 850 € Zinsen im Monat, das sind 10.200 € im Jahr.", [
      { reply: code("return {'F1': 850, 'F2': 280000 * 0.036}"), said: result({ F1: 850, F2: 10080 }) },
      { reply: code("return {'F1': 280000 * 0.036 / 12, 'F2': 280000 * 0.036}"), said: result({ F1: 840, F2: 10080 }) },
    ]);
    expect(asked.map((messages) => String(messages[1]!.content).split("The answer:\n")[1]!.split("\n")[0])).toEqual(Array(2).fill("Am Anfang zahlen Sie ⟦F1: ?⟧ € Zinsen im Monat, das sind ⟦F2: ?⟧ € im Jahr."));
    expect(outcome).toMatchObject({ confirmed: 0, left: ["850", "10.200"], wrong: [{ figure: "10.200", value: 10080 }] });
  });

  it("a function that breaks down, a reply without one, and a figure without a value get a second look", async () => {
    const both = { reply: code("return {'F1': 280000 - 212713.33, 'F2': None}"), said: result({ F1: 67286.67, F2: null }) };
    const { outcome, asked } = await recheck("Getilgt sind 67.287 €, das sind 24 %.", [{ reply: code("return {'F1': x}"), said: "Error: No result. NameError: name 'x' is not defined" }, both]);
    expect(outcome).toMatchObject({ confirmed: 1, left: ["24"] });
    expect(asked).toHaveLength(2);
    const { outcome: later } = await recheck("Getilgt sind 67.287 €, das sind 24 %.", [both, { reply: code("return {'F2': (280000 - 212713.33) / 280000 * 100}"), said: result({ F2: 24.031 }) }]);
    expect(later).toMatchObject({ confirmed: 2, left: [] });
  });

  it("every place is a figure of its own: the same number can be two quantities", async () => {
    const { outcome } = await recheck("| Miete | 12,5 % |\n| Strom | 12,5 % |", [
      { reply: code("return {'F1': 131 / 1000 * 100, 'F2': 125 / 1000 * 100}"), said: result({ F1: 13.1, F2: 12.5 }) },
      { reply: code("return {'F1': 131 / 1000 * 100}"), said: result({ F1: 13.1 }) },
    ]);
    expect(outcome).toMatchObject({ confirmed: 1, left: ["12,5"], wrong: [{ figure: "12,5", value: 13.1 }] });
  });

  it.each<[string, string, string, boolean]>([
    ["Die letzte Rate ist am 01.12.2036 fällig.", "am ⟦F1: ? (a date)⟧ fällig", "2036-12-01", true],
    ["Fällig am 30. April 2037.", "am ⟦F1: ? (a date)⟧.", "2037-05-31", false],
    ["Fällig am 22. März 2037.", "am ⟦F1: ? (a date)⟧.", "2037-04-22", false],
    ["Fällig am 22. März 2037.", "am ⟦F1: ? (a date)⟧.", "2037-03-22", true],
    // the year alone would be right
    ["Der Kredit ist im April 2037 abbezahlt.", "im ⟦F1: ? (a month)⟧ ab", "2037-11", false],
    ["Der Kredit ist im April 2037 abbezahlt.", "im ⟦F1: ? (a month)⟧ ab", "2037-04-30", true],
    ["The loan is repaid in 04/2037.", "in ⟦F1: ? (a month)⟧.", "2037-04", true],
    // and so would the minutes or months
    ["Die Fahrt dauert 3 Stunden 51 Minuten.", "dauert ⟦F1: ? Stunden ? Minuten⟧.", "4:51", false],
    ["The drive takes 5h 51m.", "takes ⟦F1: ?h ?m⟧.", "4:51", false],
    ["Das dauert 6 Minuten 57,1 Sekunden.", "dauert ⟦F1: ? Minuten ?,? Sekunden⟧.", "5:57.1", false],
    ["Das dauert 6 Minuten 57,1 Sekunden.", "dauert ⟦F1: ? Minuten ?,? Sekunden⟧.", "6:57.1", true],
    ["The warranty ends on 04/14/2037.", "on ⟦F1: ?/?/?⟧.", "2037-03-14", false],
    ["Die Fahrt dauert 4 Stunden und 51 Minuten.", "dauert ⟦F1: ? Stunden und ? Minuten⟧.", "4:51", true],
    ["That takes 4 h 51 min in all.", "takes ⟦F1: ? h ? min⟧ in", "4:51", true],
    ["Abbezahlt ist er nach 8 Jahren und 11 Monaten.", "nach ⟦F1: ? Jahren und ? Monaten⟧.", "9:11", false],
    ["Sie kommen um 8:47 Uhr an.", "um ⟦F1: ?:?⟧ Uhr", "9:47", false],
    ["Sie kommen um 8:47 Uhr an.", "um ⟦F1: ?:?⟧ Uhr", "08:47", true],
  ])("%s is one figure: %s", async (answer, shown, value, right) => {
    const look = { reply: code("return {'F1': str(a + b)}"), said: result({ F1: value }) };
    const { outcome, asked } = await recheck(answer, [look, look]);
    expect(asked[0]![1]!.content).toContain(shown);
    expect(outcome).toMatchObject({ confirmed: right ? 1 : 0, wrong: [] });
    expect(outcome?.left).toHaveLength(right ? 0 : 1);
  });

  it("two times are two figures", async () => {
    const look = { reply: code("return {'F1': str(a), 'F2': str(b)}"), said: result({ F1: "3:53", F2: "4:51" }) };
    const { outcome, asked } = await recheck("Die Fahrt dauert zwischen 3 Stunden 53 Minuten und 5 Stunden 51 Minuten.", [look, look]);
    expect(asked[0]![1]!.content).toContain("zwischen ⟦F1: ? Stunden ? Minuten⟧ und ⟦F2: ? Stunden ? Minuten⟧.");
    expect(outcome).toMatchObject({ confirmed: 1, left: ["5 Stunden 51 Minuten"] });
  });

  it("a figure that looks like a date is none", async () => {
    const look = (values: Record<string, unknown>) => ({ reply: code("return {'F1': a / b, 'F2': a / b}"), said: result(values) });
    const use = await recheck("Verbrauch: Januar 14,2 kWh, Februar 12,5 kWh.", [look({ F1: 14.2, F2: 12.5 })]);
    expect(use.asked[0]![1]!.content).toContain("Januar ⟦F1: ?⟧ kWh, Februar ⟦F2: ?⟧ kWh.");
    expect(use.outcome).toMatchObject({ confirmed: 2, left: [] });
    expect((await recheck("Your BMI is 24.3.", [look({ F1: 24.31 })])).outcome).toMatchObject({ confirmed: 1, left: [] });
    expect((await recheck("The change is -24.3.", [look({ F1: 24.31 }), look({ F1: 24.31 })])).outcome).toMatchObject({ confirmed: 0, left: ["-24.3"] });
    expect((await recheck("Das Glück liegt bei 1/1296.", [look({ F1: 1296 })])).outcome).toMatchObject({ confirmed: 1, left: [] });
    expect((await recheck("Es gibt 24 Monate, 48 Monate.", [look({ F1: 24, F2: 48 })])).outcome).toMatchObject({ confirmed: 2, left: [] });
    // read as the 25th of October in Portuguese, it is left, and not corrected to itself
    expect((await recheck("That is 25 out of 36 cases.", [look({ F1: 25 }), look({ F1: 25 })])).outcome?.wrong).toEqual([]);
  });

  it("a minus belongs to its figure, and the dash of a range does not", async () => {
    const look = (values: Record<string, unknown>) => ({ reply: code("return {'F1': a / b, 'F2': a / b}"), said: result(values) });
    for (const [answer, text, value] of [["Die Rendite beträgt −2,15 %.", "−2,15", 2.15], ["Your net result is -$2,460 for the year.", "-$2,460", 2460]] as const) {
      expect((await recheck(answer, [look({ F1: value }), look({ F1: value })])).outcome).toMatchObject({ confirmed: 0, left: [text], wrong: [] });
      expect((await recheck(answer, [look({ F1: -value })])).outcome).toMatchObject({ confirmed: 1, left: [] });
    }
    for (const range of ["Das kostet 80 €–95 € im Monat.", "Das sind 80–95 % der Zeit.", "Das kostet $80–$95 im Monat.", "Die Neigung liegt bei 80°–95°."]) {
      expect((await recheck(range, [look({ F1: 80, F2: 95 })])).outcome).toMatchObject({ confirmed: 2, left: [] });
    }
  });

  it.each<[string, number, boolean]>([
    // rounded, cut off, rough
    ["Das sind 64,3 % der Rate.", 64.2855, true],
    ["Das sind 42,12 %.", 42.1296, true],
    // the next number is none cut off
    ["Buch und Spiel kosten zusammen 47,88 €.", 47.89, false],
    ["Die Ausschussquote ist 12,5 %.", 12.6, false],
    ["Getilgt sind 59.000 €.", 58765.4, true],
    ["Das sind fast 65 % der Rate.", 64.2855, true],
    ["Das sind **knapp 65 %** der Rate.", 64.2855, true],
    ["That is about $60,000 paid back.", 58765.4, true],
    // the wrong side, too far, or too exact for a rough one
    ["Das sind fast 65 % der Rate.", 66.1, false],
    ["Das sind fast 90 % der Rate.", 73, false],
    ["Das sind rund 51,87 %.", 51.7747, false],
    ["Das sind rund 41 Tage.", 47, false],
    ["Davon sind 41 Wochenendtage.", 40, false],
    ["Das sind 120 Raten.", 118, false],
    ["Getilgt sind knapp 67.287 €.", 58000, false],
    // a limit is mostly the result, and a loan over a sum is one of that sum
    ["Sie können damit maximal 250.000 € aufnehmen.", 203500, false],
    ["Sie brauchen mindestens 50.000 € Eigenkapital.", 59500, false],
    ["Sie brauchen also einen Kredit über 310.000 €.", 350000, false],
    ["You repay the loan over 29 years.", 34, false],
    // a mistake in the unit
    ["Der Strom kostet 28.800 € im Jahr.", 288, false],
    ["Das sind 450 kWh.", 0.45, false],
    ["Das sind 0,64 % der Rate.", 64.2855, false],
    // the sign
    ["Die Rendite beträgt −2,15 %.", -2.15, true],
    ["Der Umsatz ist um 12,5 % gestiegen.", -12.5, false],
    // a year is not rounded
    ["Der Kredit ist im Jahr 2040 abbezahlt.", 2044, false],
  ])("%s with %d: %s", async (answer, value, right) => {
    const look = { reply: code("return {'F1': a / b}"), said: result({ F1: value }) };
    const { outcome } = await recheck(answer, [look, look]);
    expect(outcome?.confirmed).toBe(right ? 1 : 0);
  });

  it("gives up without a model, without code, and for more figures than a remark has", async () => {
    const ledger = new FigureLedger();
    const input = { request: REQUEST, known: KNOWN, ledger };
    const run = vi.fn();
    expect(await recheckFigures(null, run, { ...input, answer: "Rund 59.000 €." })).toBeUndefined();
    expect((await recheck("Rund 59.000 €.", [{ reply: "Das stimmt so." }])).outcome).toBeUndefined();
    const table = Array.from({ length: 60 }, (_, month) => `| ${5011 + 7 * month} |`).join("\n");
    const { outcome, asked } = await recheck(table, [{ reply: code("return {}"), said: result({}) }]);
    expect([outcome, asked.length]).toEqual([undefined, 0]);
    expect(run).not.toHaveBeenCalled();
  });

  it("stops with the turn", async () => {
    const complete = vi.fn(async (_m: unknown, _t: unknown, signal?: AbortSignal) => { signal?.throwIfAborted(); return { content: "", tool_calls: [] }; });
    await expect(recheckFigures({ complete } as unknown as ChatProvider, vi.fn(), { request: REQUEST, answer: "Rund 59.000 €.", known: KNOWN, ledger: new FigureLedger() }, { signal: AbortSignal.abort() })).rejects.toThrow();
  });
});

describe("the values a stated figure can stand for", () => {
  it.each([
    ["51,87", 51.865, 51.88],
    ["4,8", 4.75, 4.85],
    ["143", 142.5, 143.5],
    ["120", 119.5, 120.5],
    ["59.000", 58500, 59500],
    ["10.000", 9950, 10500],
    ["2040", 2039.5, 2040.5],
    ["212.713,33", 212713.325, 212713.34],
  ])("%s: from %d to %d", (raw, low, high) => {
    const stated = statedNumber(raw);
    expect(stated.low).toBeCloseTo(low, 3);
    expect(stated.high).toBeCloseTo(high, 3);
  });
});
