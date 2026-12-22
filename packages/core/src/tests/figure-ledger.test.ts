import { describe, expect, it } from "vitest";
import { FigureLedger } from "../agent/figure-ledger.js";

/**
 * Which figures of an answer the run received, by value (agent/figure-ledger.ts). By their digits alone
 * "10 % von 4.870 € sind 48,70 €" was a received figure, and a table handed over as "1200,950" was not.
 */
const unaccounted = (given: string[], answer: string, calculated: unknown[] = []): string[] => {
  const ledger = new FigureLedger();
  for (const text of given) ledger.receive(text);
  for (const value of calculated) ledger.calculated(value);
  return ledger.unaccounted(answer);
};

describe("a result with the digits of a given figure is still a result", () => {
  it.each([
    ["Was sind 10 % von 4870 Euro?", "10 % von 4.870 € sind 487 €", ["487"]],
    ["Was sind 10 % von 4870 Euro?", "10 % von 4.870 € sind 48,70 €", ["48,70"]],
    ["Was kosten 10 Stück zu 1250 €?", "Das sind 12.500 €", ["12.500"]],
    ["3 Stück zu 1.000 €", "Das sind 3.000 €", ["3.000"]],
    ["15 Jahre", "Das sind 15.000 €", ["15.000"]],
    ["280.000 Euro, Restschuld 212.713,33 €", "Getilgt sind 67.286,67 €", ["67.286,67"]],
    ["750 l", "Das sind 141 277 500 J", ["141 277 500"]],
  ])("%s → %s", (given, answer, open) => {
    expect(unaccounted([given], answer)).toEqual(open);
  });
});

describe("a given figure in another form is the same figure", () => {
  it.each([
    ["grouped and with cents", "1250 €", "1.250,00 €"],
    ["a table row", "monat,umsatz,kosten\nJan,1200,950\nFeb,1500,870", "Januar mit 1.200 € Umsatz und 950 € Kosten"],
    ["a list without spaces", "[120,135,150]", "120, 135 und 150"],
    ["figures of a list, spaced", "120 und 135 und 150", "120 135 150"],
    ["a percentage as a share", "19 % von 4870", "0,19 × 4.870"],
    ["thousands and millions", "2.200 W, 1,2 Mio Euro, 15 Mio Euro", "2,2 kW, 1.200.000 €, 15.000.000 €"],
    ["rounded, from three digits on", "1306.67 und 212713.33 und 1306667", "1.307, 1.310, 212.700 € und 1,31 Mio"],
    ["the version of a program", "found v18.17.0", "Node 18.17.0 und Node 18"],
    ["a time, a range, a chapter, an address", "um 15:30 Uhr, 10-20 Stück, Kapitel 3.2.1, 10.12.0.245", "15:30 Uhr, 10–20 Stück, Kapitel 3.2.1, 10.12.0.245"],
  ])("%s", (_what, given, answer) => {
    expect(unaccounted([given], answer)).toEqual([]);
  });

  it("two digits of what was given are no rounding of it, and neither is a wrong one", () => {
    expect(unaccounted(["Es waren 4.843 h"], "rund 4,8 Stunden")).toEqual(["4,8"]);
    expect(unaccounted(["1306.67"], "1.308 €, 1.300 €")).toEqual(["1.308", "1.300"]);
  });

  it("nobody rounds a year: 7 mal 29 is not 2026", () => {
    expect(unaccounted(["Heute ist 2026-12-22, 7 mal 29?"], "Das sind 203.")).toEqual(["203"]);
    expect(unaccounted(["13 mal 17? Heute 22.12.2026"], "221")).toEqual(["221"]);
  });

  it("figures of one digit and the numbers of a list prove nothing", () => {
    expect(unaccounted([], "5,00 € und 7\n1. eins\n2. zwei\n10. zehn\n11) elf")).toEqual([]);
  });

  it("each figure is named once, as it is written", () => {
    expect(unaccounted([], "12,5 kg, also 12,5 kg, und 1.040 g")).toEqual(["12,5", "1.040"]);
  });
});

describe("what a calculation returned", () => {
  it.each([
    ["rounded to two digits", { h: 4.843, hours: 19.96, km: 99.97 }, "rund 4,8 Stunden, 20 Stunden, 100 km"],
    ["a share as a percentage", { share: 0.5, p: 0.517746913580247 }, "50 % und 51,77 % (0,5177)"],
    ["a program's figures as a person writes them", { vat: 925.3, gross: 5795.3 }, "925,30 €; 5.795,30 €"],
    ["cents", { eur: 0.85 }, "85 Cent"],
    ["grouped by spaces", { j: 141277500, s: 17441.97 }, "141 277 500 J, 17 442 s"],
    ["in a formula", { x: 0.666666666666667, y: 135000.5 }, "$x = 0{,}6667$ und $135\\,000{,}5$"],
  ])("%s", (_what, returned, answer) => {
    expect(unaccounted([], answer, [returned])).toEqual([]);
  });

  it("a long whole number is not itself but for one digit", () => {
    expect(unaccounted([], "12193263113702179522374638011112635269", ['{"p": 12193263113702179522374638011112635268}'])).toHaveLength(1);
  });

  it("thousands grouped by a space are one number, not the parts it is written in", () => {
    expect(unaccounted(["Loyer 1 500 € plus charges 2 500 €"], "Cela fait 5 500 € au total.")).toEqual(["5 500"]);
    expect(unaccounted(["1 000 € + 2 000 €"], "3 000 €")).toEqual(["3 000"]);
    expect(unaccounted(["12 Stück zu 500 €"], "12 500 €")).toEqual(["12 500"]);
    expect(unaccounted(["1 500 € + 2 500 €"], "1 500 €, 2 500 €, 4 000 €", [{ total: 4000 }])).toEqual([]);
    // A list of figures it was given stays one.
    expect(unaccounted(["120, 135 und 150 Grad"], "bei 120 135 150 Grad oder 120 135")).toEqual([]);
  });

  it("a result of one digit and zeros is itself in thousands and with decimals", () => {
    expect(unaccounted([], "40 kWh", [{ energy_wh: 40000 }])).toEqual([]);
    expect(unaccounted([], "200 €", ['{"total": "200.000"}'])).toEqual([]);
    expect(unaccounted(["40000 Wh"], "40 kWh")).toEqual(["40"]);
  });

  it("a formula's figure nobody returned is open", () => {
    expect(unaccounted([], "1\\,234", [{ x: 17 }])).toEqual(["1\\,234"]);
  });
});

describe("dates", () => {
  it("a date is the same in every notation, months by name in several languages", () => {
    const answer = "Am 22.03.2027, 22.3.2027, 22.03.27, 22.03., 22. März 2027, March 22, 2027, le 22 mars 2027";
    expect(unaccounted([], answer, ['{"end":"2027-03-22"}'])).toEqual([]);
    expect(unaccounted(["Ich bin am 6. Februar 1987 geboren."], "Vom 6.2.1987 an")).toEqual([]);
    expect(unaccounted([], "Vom 6.2.1987 an", ["date(1987, 2, 6)"])).toEqual([]);
  });

  it("another day is another date", () => {
    expect(unaccounted([], "Am 23.03.2027.", ['{"end":"2027-03-22"}'])).toEqual(["23.03.2027"]);
  });

  it("a decimal before the full stop of its sentence is no date", () => {
    expect(unaccounted([], "The average is 12.5.", ['{"avg": 12.5}'])).toEqual([]);
    expect(unaccounted(["Python 3.11 or newer"], "You need Python 3.11. 30 packages follow.")).toEqual(["30"]);
    expect(unaccounted([], "The average is 12.6.", ['{"avg": 12.5}'])).toEqual(["12.6."]);
    expect(unaccounted([], "Am 12.5. geht es los.", ['{"start":"2027-05-12"}'])).toEqual([]);
  });

  it("words that only look like a date are read as what they hold", () => {
    expect(unaccounted(["22 mm, Report from March 2025"], "22 mm laut March 2025")).toEqual([]);
  });
});

describe("what the run claimed itself", () => {
  it("stays its own when a tool hands it back, figures and dates alike", () => {
    const ledger = new FigureLedger();
    ledger.receive("Wann endet die Frist?");
    ledger.claim({ code: "...", error: 'returned {"end": "2027-03-23", "rest": 214961.33}' });
    ledger.receive('failed: {"end": "2027-03-23", "rest": 214961.33}', true);
    expect(ledger.unaccounted("Die Frist endet am 23.03.2027, offen sind 214.961,33 €.")).toEqual(["23.03.2027", "214.961,33"]);
  });

  it("does not take back what the run had been given", () => {
    const ledger = new FigureLedger();
    ledger.receive("280.000 Euro");
    ledger.claim({ principal: 280000 });
    ledger.receive("280000", true);
    expect(ledger.unaccounted("280.000 €")).toEqual([]);
  });
});

it("a figure at a skipped place is not reported, and what is accounted for can be found", () => {
  const ledger = new FigureLedger();
  ledger.receive("1250");
  const text = "1.250 € und 4711";
  expect(ledger.unaccounted(text, [{ start: 12, end: 16 }])).toEqual([]);
  expect(ledger.accountedSpans(text).map((span) => text.slice(span.start, span.end))).toEqual(["1.250"]);
});

it("reads a long history once, not once for every figure of the answer", () => {
  const ledger = new FigureLedger();
  ledger.receive(Array.from({ length: 60_000 }, (_, i) => `Zeile ${i}: ${(i * 7919) % 1_000_003},${i % 97}`).join("\n"));
  const start = performance.now();
  ledger.unaccounted(Array.from({ length: 400 }, (_, i) => `${123_456 + i * 31},5`).join(" € "));
  expect(performance.now() - start).toBeLessThan(5_000);
});
