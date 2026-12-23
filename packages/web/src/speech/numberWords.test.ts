import { describe, expect, it } from "vitest";
import { englishDigitRows, germanCardinal, germanNumbersInWords } from "./numberWords";

describe("germanCardinal", () => {
  it.each([
    [0, "null"], [1, "eins"], [16, "sechzehn"], [17, "siebzehn"], [21, "einundzwanzig"], [30, "dreißig"], [77, "siebenundsiebzig"],
    [100, "einhundert"], [101, "einhunderteins"], [240, "zweihundertvierzig"], [1_000, "eintausend"], [1_001, "eintausendeins"],
    [21_300, "einundzwanzigtausenddreihundert"], [101_000, "einhunderteintausend"],
    [1_000_000, "eine Million"], [2_500_001, "zwei Millionen fünfhunderttausendeins"], [3_000_000_000, "drei Milliarden"],
  ])("says %d", (value, words) => {
    expect(germanCardinal(value)).toBe(words);
  });
});

describe("germanNumbersInWords", () => {
  const cases: Array<[written: string, spoken: string]> = [
    // Amounts, years and decimals.
    ["240 Euro und 1.283 Euro", "zweihundertvierzig Euro und eintausendzweihundertdreiundachtzig Euro"],
    ["im Jahr 1984 und 2026", "im Jahr neunzehnhundertvierundachtzig und zweitausendsechsundzwanzig"],
    ["die 90er und die 1920er Jahre", "die neunziger und die neunzehnhundertzwanziger Jahre"],
    ["1,05 Prozent und 0,5 Liter", "eins Komma null fünf Prozent und null Komma fünf Liter"],
    // One: the noun after it decides, and where the digit does not tell its gender, it stays.
    ["1 Stunde, 1 Tasse, 1 Euro, 1 bis 2 Tage", "eine Stunde, eine Tasse, ein Euro, ein bis zwei Tage"],
    ["Nummer 1, 1:1 und 1 Jacke", "Nummer eins, eins zu eins und 1 Jacke"],
    ["von 1 bis 10, die 1-tägige Reise", "von eins bis zehn, die ein-tägige Reise"],
    ["in 1 Stunde, vor 1 Jahr, nach 1 Uhr", "in einer Stunde, vor einem Jahr, nach ein Uhr"],
    // A sign stays with its number.
    ["-5 Grad, zwischen −2 und 4 Grad", "minus fünf Grad, zwischen minus zwei und vier Grad"],
    ["-5 bis -2 Grad und -5-3 Grad", "minus fünf bis minus zwei Grad und minus fünf bis drei Grad"],
    ["Nachts –3 Grad, heute – 5 Leute, –5 Leute", "Nachts minus drei Grad, heute – fünf Leute, –5 Leute"],
    ["10 - 20 = -10", "zehn minus zwanzig gleich minus zehn"],
    ["UTC-5, GMT+1, 90.+3, Android 14+", "UTC minus fünf, GMT plus eins, neunzig plus drei, Android vierzehn plus"],
    ["§§ 5 und 6, ≈ 5, <= 5, √16", "Paragrafen fünf und sechs, ungefähr fünf, höchstens fünf, Wurzel aus sechzehn"],
    ["5² und 10²³", "fünf hoch zwei und zehn hoch dreiundzwanzig"],
    ["im Jahr 2024¹ und 2025², 30¹ Leute", "im Jahr 2024¹ und 2025², 30¹ Leute"],
    ["C# 12, x≥3", "C# zwölf, x mindestens drei"],
    // Numbers that are read out: digit by digit, in the groups they are written in.
    ["Tel. 0221 1234567", "Tel. null zwei zwei eins, eins zwei drei vier fünf sechs sieben"],
    ["+49 (431) 555-0132", "plus vier neun, vier drei eins, fünf fünf fünf, null eins drei zwei"],
    ["Die Belegnummer ist 000 418 227.", "Die Belegnummer ist null null null, vier eins acht, zwei zwei sieben."],
    ["PIN 0417", "PIN null vier eins sieben"],
    ["Konto 12345678", "Konto eins zwei drei vier fünf sechs sieben acht"],
    ["Referenz 65-882-1904", "Referenz sechs fünf, acht acht zwei, eins neun null vier"],
    ["Bestellung AB-4471-Z und COVID-19", "Bestellung AB, vier vier sieben eins, Z und COVID neunzehn"],
    ["2026 14 Uhr", "zweitausendsechsundzwanzig vierzehn Uhr"],
    ["im Jahr 2026 12 Stück", "im Jahr zweitausendsechsundzwanzig zwölf Stück"],
    ["am 03/11", "am null drei elf"],
    ["Modell 05-12", "Modell null fünf zwölf"],
    ["Aktenzeichen 4711-4812", "Aktenzeichen vier sieben eins eins, vier acht eins zwei"],
    ["Moosweg 14b, 24999 Moosgrund", "Moosweg 14b, zwei vier neun neun neun Moosgrund"],
    ["Postfach 12 34, 70173 Moosgrund", "Postfach zwölf vierunddreißig, sieben null eins sieben drei Moosgrund"],
    ["Haus 3, 45000 Euro", "Haus drei, fünfundvierzigtausend Euro"],
    ["im Jahr 2019, 12000 Besucher", "im Jahr zweitausendneunzehn, zwölftausend Besucher"],
    ["+49 (0)431 5550132", "plus vier neun, null, vier drei eins, fünf fünf fünf null eins drei zwei"],
    ["Nummer 1234567890123", "Nummer eins zwei drei vier fünf sechs sieben acht neun null eins zwei drei"],
    // Spans, results, fractions, calculations.
    ["Seite 12-18", "Seite zwölf bis achtzehn"],
    ["10–12 Stück, 4-0 gewonnen", "zehn bis zwölf Stück, vier null gewonnen"],
    ["Es steht 3:2, im Maßstab 1:25.000", "Es steht drei zu zwei, im Maßstab eins zu fünfundzwanzigtausend"],
    ["2½ Tassen, ½ Liter, 3/4 Liter", "zweieinhalb Tassen, ein halb Liter, drei Viertel Liter"],
    ["48 ÷ 6 = 8 und 3 × 4", "achtundvierzig geteilt durch sechs gleich acht und drei mal vier"],
    ["10 - 3 = 7, 7 = 10 – 3, 10 − 3", "zehn minus drei gleich sieben, sieben gleich zehn minus drei, zehn minus drei"],
    // A dash with spaces is a pause where nothing is calculated.
    ["Termin 2 – 15 Uhr", "Termin zwei – fünfzehn Uhr"],
    ["2 + 3 = 5, dann Tag 1 – 25 Leute", "zwei plus drei gleich fünf, dann Tag eins – fünfundzwanzig Leute"],
    ["2x täglich, 24/7", "zwei mal täglich, vierundzwanzig sieben"],
    ["§ 5, #12, >3", "Paragraf fünf, Nummer zwölf, größer als drei"],
    ["12-7=5, 10 - 3 ergibt 7", "zwölf minus sieben gleich fünf, zehn minus drei ergibt sieben"],
    ["10 - 3 ist 7, 5 – 8 ist -3.", "zehn minus drei ist sieben, fünf minus acht ist minus drei."],
    ["12-7 ist 5.", "zwölf minus sieben ist fünf."],
    ["Von 10 – 12 ist 1 Gruppe da.", "Von zehn – zwölf ist 1 Gruppe da."],
    ["(3 + 4) * 2 = 14", "(drei plus vier) mal zwei gleich vierzehn"],
    ["Moosgrund 2:1 Birkenau, zu 1 Buch", "Moosgrund zwei zu eins Birkenau, zu 1 Buch"],
    ["2-3x täglich", "zwei bis drei mal täglich"],
    // A slash: a share, so many of so many, or two numbers side by side.
    ["3/5 der Leute, 3/8 des Kuchens, 1/8 Liter", "drei Fünftel der Leute, drei Achtel des Kuchens, ein Achtel Liter"],
    ["Du brauchst 1/2.", "Du brauchst ein halb."],
    ["1/2 + 1/4 = 3/4", "ein halb plus ein Viertel gleich drei Viertel"],
    ["2 1/2 Stunden, 1/2 Stunde, in ½ Stunde, ⅜ Liter", "zweieinhalb Stunden, eine halbe Stunde, in einer halben Stunde, drei Achtel Liter"],
    ["Seite 2/5, Note 7/10", "Seite zwei von fünf, Note sieben von zehn"],
    ["3/6 Sterne, 4,7/5 Sterne, 12/40 Seiten", "drei von sechs Sterne, vier Komma sieben von fünf Sterne, zwölf von vierzig Seiten"],
    ["Saison 2024/25, 3/8 Grad", "Saison zweitausendvierundzwanzig fünfundzwanzig, drei acht Grad"],
    ["81/9 = 9", "einundachtzig geteilt durch neun gleich neun"],
    ["2 1/2 Prozent, um 1/4 Prozent auf 5 3/8 Prozent", "zweieinhalb Prozent, um ein Viertel Prozent auf fünf und drei Achtel Prozent"],
    ["7 1/2 Grad, um 1/2 Grad wärmer, 5 3/8 Grad", "siebeneinhalb Grad, um ein halb Grad wärmer, fünf und drei Achtel Grad"],
    ["5/6 Aufgaben, 3/7 Dateien", "fünf von sechs Aufgaben, drei von sieben Dateien"],
    ["3/4 Gurke, 1/8 Paprika, 7/8 Takt, 1/60 Sekunde", "drei Viertel Gurke, ein Achtel Paprika, sieben Achtel Takt, eins sechzig Sekunde"],
    ["Quote 2,35:1, Endstand 78:81 und 3 : 2", "Quote zwei Komma drei fünf zu eins, Endstand achtundsiebzig zu einundachtzig und drei zu zwei"],
    // How long something took.
    ["2:01:39 Stunden", "zwei Stunden eine Minute neununddreißig Sekunden"],
    ["1:30 Stunden, 4:30 Minuten", "eine Stunde dreißig Minuten, vier Minuten dreißig Sekunden"],
    ["um 14:03:27, 2:03:45 Uhr, 14:00:01 Uhr", "um vierzehn Uhr drei und siebenundzwanzig Sekunden, zwei Uhr drei und fünfundvierzig Sekunden, vierzehn Uhr und eine Sekunde"],
    // No rule reads these: they stay whole, and none of their digits becomes a word.
    ["1,3/2,0 und 1,000,000 und 1,2,3", "1,3/2,0 und 1,000,000 und 1,2,3"],
    ["22-12-2026, 1,79⁹ und 00:1A:2B", "22-12-2026, 1,79⁹ und 00:1A:2B"],
    ["2.500.000.000.000 Euro", "2.500.000.000.000 Euro"],
    // Versions and times.
    ["v2.4.1 und Version 0.9", "Version zwei Punkt vier Punkt eins und Version null Punkt neun"],
    ["2:03:45 und 14:05", "zwei Stunden drei Minuten fünfundvierzig Sekunden und vierzehn Uhr fünf"],
    // Names and addresses are left to the voice.
    ["A4, CO2, S24, K7", "A4, CO2, S24, K7"],
    ["bericht-2026-10-11.pdf auf docs.example.test", "bericht-2026-10-11.pdf auf docs.example.test"],
  ];

  it.each(cases)("%s", (written, spoken) => {
    expect(germanNumbersInWords(written)).toBe(spoken);
  });

  it("says every amount of a million and more as one number", () => {
    expect(germanNumbersInWords("1.200.000 Leute und 12.500.000.000 Euro")).toBe("eine Million zweihunderttausend Leute und zwölf Milliarden fünfhundert Millionen Euro");
  });

  it("looks for a file's name in a long word in little time", () => {
    const start = performance.now();
    germanNumbersInWords("a".repeat(2_000));
    expect(performance.now() - start).toBeLessThan(400);
  });

  it("changes nothing more the second time", () => {
    for (const [, spoken] of cases) expect(germanNumbersInWords(spoken)).toBe(spoken);
  });
});

describe("englishDigitRows", () => {
  it("says rows of digits one by one, and leaves other numbers to the voice", () => {
    expect(englishDigitRows("Call 555-0134 or +1 (415) 555-0132.")).toBe("Call five five five, zero one three four or plus one, four one five, five five five, zero one three two.");
    expect(englishDigitRows("Order 000 418 227 costs $19.99 for 3 to 5 people in 2026.")).toBe("Order zero zero zero, four one eight, two two seven costs $19.99 for 3 to 5 people in 2026.");
    expect(englishDigitRows("2026-10-11 and 10/11/2026")).toBe("2026-10-11 and 10/11/2026");
  });
});
