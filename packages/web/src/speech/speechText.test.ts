import { describe, expect, it } from "vitest";
import { spokenLength, toSpokenForm } from "./spokenForm";
import {
  detectLanguage,
  isShortForSpeech,
  languageCode,
  leadSentences,
  localeFor,
  piecesWithin,
  sentencesOf,
  speechChunks,
  spokenMs,
  spokenOpening,
  synthesisMs,
  toSpeakableText,
  VOICE_PACE,
} from "./speechText";

describe("toSpeakableText", () => {
  it("reads markdown as sentences: no marks, code, URLs or emoji, and a pause after each heading and item", () => {
    const markdown = [
      "## Ergebnis",
      "",
      "Das **Wetter** in [Berlin](https://example.com/berlin) ist _heute_ gut ✅ — siehe https://wetter.example.com/x?y=1.",
      "",
      "- Temperatur `22 °C`",
      "- Wind schwach",
      "",
      "```js",
      "console.log('nicht vorlesen');",
      "```",
      "",
      "| Tag | Wert |",
      "| --- | ---: |",
      "| Mo | 20 |",
      "",
      "---",
      "> Ein Zitat",
    ].join("\n");
    expect(toSpeakableText(markdown)).toBe(
      "Ergebnis. Das Wetter in Berlin ist heute gut — siehe. Temperatur 22 °C. Wind schwach. Tag, Wert. Mo, 20. Ein Zitat.",
    );
  });

  it("keeps snake_case names and arithmetic, and drops long inline code", () => {
    expect(toSpeakableText("Set max_tokens to 5 * 3 now")).toBe("Set max_tokens to 5 * 3 now.");
    expect(toSpeakableText(`Run \`${"x".repeat(60)}\` first`)).toBe("Run first.");
  });

  it("keeps the day of a date that opens a line, and drops the number of a list item", () => {
    expect(toSpeakableText("22. Dezember ist ein Dienstag.\n1. Mehl\n2) Eier")).toBe("22. Dezember ist ein Dienstag. Mehl. Eier.");
  });

  it("drops the numbers that point to a source, and keeps other brackets", () => {
    expect(toSpeakableText("Die Brücke ist gesperrt [1]. Bis Mai [2](https://example.test/a). Siehe [Plan](https://example.test/b), Feld a[3]."))
      .toBe("Die Brücke ist gesperrt. Bis Mai. Siehe Plan, Feld a[3].");
  });

  it("ends a line after the abbreviation it ends with, and does not go on into the next", () => {
    const text = toSpeakableText("- WLAN inkl.\n- Parkplatz 12 € pro Tag\n- Frühstück inkl.");
    expect(sentencesOf(text)).toEqual(["WLAN inkl..", "Parkplatz 12 € pro Tag.", "Frühstück inkl."]);
    expect(toSpokenForm(text, "de")).toBe("WLAN inklusive. Parkplatz zwölf Euro pro Tag. Frühstück inklusive.");
  });

  it("is empty for a reply that is only code or a link", () => {
    expect(toSpeakableText("```\ncode\n```")).toBe("");
    expect(toSpeakableText("https://example.com")).toBe("");
  });
});

describe("detectLanguage", () => {
  it("tells German, English and Polish apart", () => {
    expect(detectLanguage("Ich habe das Wetter für dich nachgeschlagen, es ist sonnig.")).toBe("de");
    expect(detectLanguage("I looked up the weather for you and it is sunny.")).toBe("en");
    expect(detectLanguage("Sprawdziłem pogodę, jest słonecznie i nie pada.")).toBe("pl");
  });

  // The previous detector counted " i " as Polish: English with "I" in it came out Polish.
  it("does not read the English 'I' as Polish", () => {
    expect(detectLanguage("I think I know what I want.")).toBe("en");
  });

  it("does not guess when the text says nothing", () => {
    expect(detectLanguage("OK")).toBeUndefined();
    expect(detectLanguage("42")).toBeUndefined();
  });
});

describe("languageCode / localeFor", () => {
  it("reduces names and locales to a two-letter code", () => {
    expect(["German", "de-DE", "de_de", "en", "English", "auto", "", undefined, "Klingonisch"].map(languageCode))
      .toEqual(["de", "de", "de", "en", "en", undefined, undefined, undefined, undefined]);
    expect(localeFor("de")).toBe("de-DE");
    expect(localeFor("fr")).toBe("fr");
  });
});

describe("sentencesOf", () => {
  it("does not cut after the period of a day, an ordinal, an initial or an abbreviation", () => {
    for (const sentence of [
      "Der Termin ist am 22. Dezember um 15 Uhr, z. B. mit der Linie 4.",
      "Auf dem 3. Platz landet J. Berg.",
      "Am 22.12. um neun kommt Dr. Lindqvist, d. h. in zwei Tagen.",
      "Er kam als 3. ins Ziel.",
      "Es sind ca. 5 Min. Fußweg bis zur Moosgrunder Str. 12.",
      "Please ask Dr. Lindqvist, e.g. about No. 5 on Dec. 22.",
      "Offen Mo. 9 bis 17 Uhr, Di. – Do. bis 12 Uhr und am Sa. Vormittag.",
      "Die Lindqvist GmbH & Co. KG sitzt am Moosgrund Hbf. Gleis 3.",
      "Berg Inc. moved to Mt. Moos, see Fig. 3 in Vol. 2.",
      "Das steht in § 5 Abs. 3 S. 2 BGB.",
      "In der Eichenstr. 5 kostet es 240 Tsd. Euro, sagt Kpt. Berg.",
      "Es war um 300 v. Chr. Moosgrund gab es da noch nicht.",
    ]) expect(sentencesOf(`${sentence} Danach geht es weiter.`), sentence).toEqual([sentence, "Danach geht es weiter."]);
  });

  it("cuts after a number, a unit or a letter that ends its sentence", () => {
    expect(sentencesOf("Es waren 22. Dann ging er.")).toEqual(["Es waren 22.", "Dann ging er."]);
    expect(sentencesOf("Das war 2025. Moosgrund wuchs.")).toEqual(["Das war 2025.", "Moosgrund wuchs."]);
    expect(sentencesOf("Es werden 22 °C. Mittags wird es heiß.")).toEqual(["Es werden 22 °C.", "Mittags wird es heiß."]);
    expect(sentencesOf("Das kostet 3,50. Moosgrund ist günstig.")).toEqual(["Das kostet 3,50.", "Moosgrund ist günstig."]);
    expect(sentencesOf("No. I mean it.")).toEqual(["No.", "I mean it."]);
    expect(sentencesOf("Er wohnt in der Eichenstr. Dort ist es ruhig.")).toEqual(["Er wohnt in der Eichenstr.", "Dort ist es ruhig."]);
    expect(sentencesOf("Ja, so. 9 Uhr passt.")).toEqual(["Ja, so.", "9 Uhr passt."]);
    expect(sentencesOf("Er kommt am Mo. Dann reden wir.")).toEqual(["Er kommt am Mo.", "Dann reden wir."]);
  });

  it("cuts after a day that ends its sentence, before a verb as well", () => {
    for (const next of ["Soll ich dich erinnern?", "Möchtest du ihn verschieben?", "Holen wir ihn ab?", "Leider ist das ein Samstag."]) {
      expect(sentencesOf(`Der Termin ist am 22. ${next}`)).toEqual(["Der Termin ist am 22.", next]);
    }
    expect(sentencesOf("Am 22. Dezember wir alle, beim 3. Mal er allein.")).toHaveLength(1);
  });

  it("does not cut inside a quotation, nor where a small letter goes on with the sentence", () => {
    expect(sentencesOf("Sie sagte: „Komm her. Ich warte.“ Dann ging sie.")).toEqual(["Sie sagte: „Komm her. Ich warte.“", "Dann ging sie."]);
    expect(sentencesOf("„Komm her!“ rief er. Alle kamen.")).toEqual(["„Komm her!“ rief er.", "Alle kamen."]);
    expect(sentencesOf("He said \"Go. Now.\" Then he left.")).toEqual(["He said \"Go. Now.\"", "Then he left."]);
    expect(sentencesOf("Also ... ich denke ja. Hm... Gut.")).toEqual(["Also ... ich denke ja.", "Hm...", "Gut."]);
    // An opening mark that is never closed quotes nothing.
    expect(sentencesOf("Das „Haus. Es steht. Noch.")).toEqual(["Das „Haus.", "Es steht.", "Noch."]);
  });
});

/** Answers as they are given in a conversation, in German. */
const ANSWERS = [
  "Morgen wird es in Moosgrund überwiegend sonnig, mit Höchstwerten um 22 °C. Am Nachmittag ziehen von Westen her ein paar Wolken auf, es bleibt aber trocken. Einen Schirm brauchst du also nicht.",
  "Der Termin mit Mira Lindqvist steht jetzt am 22. Dezember um 15 Uhr im Kalender. Ich habe eine Erinnerung eine Stunde vorher eingetragen. Soll ich ihr auch eine Einladung schicken?",
  "Ja, das klappt. Du fährst am 22. Dezember um 15:30 Uhr, z. B. mit der Linie 4 vom Marktplatz bis zum Hauptbahnhof, und steigst dort in den Regionalzug nach Moosgrund um. Insgesamt bist du etwa 45 Minuten unterwegs.",
  "Guten Morgen, Mira! Du hast heute drei Termine, der erste beginnt um 9 Uhr. Danach ist bis zum Mittag frei, und am Nachmittag kommt noch das Gespräch mit der Werkstatt.",
  "Für vier Personen nimmst du 500 g Mehl, 3 Eier und eine Prise Salz. Verrühre alles zu einem glatten Teig, lass ihn eine halbe Stunde ruhen und drücke ihn dann portionsweise ins kochende Wasser. Sobald die Spätzle oben schwimmen, sind sie fertig.",
  "Der Zug hat 20 Minuten Verspätung. Du erreichst den Anschluss in Moosgrund trotzdem, denn der wartet auf Reisende aus deinem Zug. Falls es doch nicht klappt, fährt eine Stunde später der nächste.",
  "Das sind 1.299,00 €, also ca. 108 € im Monat. Im Vergleich zum letzten Angebot sparst du damit rund 12 %, allerdings läuft der Vertrag zwei Jahre. Wenn du lieber flexibel bleibst, ist das andere Angebot besser.",
  "Photosynthese ist der Vorgang, bei dem Pflanzen aus Licht, Wasser und Kohlendioxid Zucker und Sauerstoff machen. Das Blattgrün fängt das Licht ein und liefert so die Energie für die Umwandlung. Den Zucker nutzt die Pflanze zum Wachsen, den Sauerstoff gibt sie an die Luft ab.",
  "In deinem Postfach sind vier neue Nachrichten. Wichtig ist nur die von Jonas Berg: Er braucht bis Freitag deine Rückmeldung zum Angebot. Die anderen drei sind Newsletter, die kannst du dir später ansehen. Soll ich ihm schon einmal antworten, dass du dich darum kümmerst?",
  "Leider habe ich dazu nichts Aktuelles gefunden. Die letzte Meldung ist vom 3. November und sagt nur, dass die Brücke bis Ende des Jahres gesperrt bleibt. Ich kann bei der Stadt nachfragen oder morgen noch einmal nachsehen, was ist dir lieber?",
];

interface Pace { synthesis(chars: number): number; sound(chars: number): number }

/** What the voice is taken to need, cautiously. */
const MODEL: Pace = { synthesis: synthesisMs, sound: spokenMs };

/** What it needed when it was measured: milliseconds for these lengths, at 1.6 times real time. */
const MEASURED_POINTS = [[9, 1_000], [37, 1_500], [78, 2_800], [279, 8_000]] as const;
const measuredSynthesis = (chars: number) => {
  const upper = Math.min(MEASURED_POINTS.length - 1, Math.max(1, MEASURED_POINTS.findIndex(([length]) => length >= chars)));
  const [fromChars, fromMs] = MEASURED_POINTS[upper - 1]!;
  const [toChars, toMs] = MEASURED_POINTS[upper]!;
  return fromMs + ((chars - fromChars) * (toMs - fromMs)) / (toChars - fromChars);
};
const MEASURED: Pace = { synthesis: measuredSynthesis, sound: (chars) => measuredSynthesis(chars) * 1.6 };

/**
 * The silence before each piece, the first one's being the wait for the voice. The service makes one
 * piece at a time, and the player asks for a few pieces beyond the one that is playing.
 */
function silences(lengths: readonly number[], pace: Pace): number[] {
  const made: number[] = [];
  const ended: number[] = [];
  return lengths.map((length, index) => {
    made[index] = Math.max(made[index - 1] ?? 0, ended[index - VOICE_PACE.piecesAhead - 1] ?? 0) + pace.synthesis(length);
    const start = Math.max(ended[index - 1] ?? 0, made[index]!);
    const silence = start - (ended[index - 1] ?? 0);
    ended[index] = start + pace.sound(length);
    return silence;
  });
}

describe("spokenLength", () => {
  it("counts a figure as long as it is to say", () => {
    expect(spokenLength("Das ist ein Satz.", "de")).toBe(17);
    expect(spokenLength("1.283,55 €", "de")).toBe("zwölfhundertdreiundachtzig Euro fünfundfünfzig".length);
    expect(spokenLength("0171 5550123", "de")).toBe("null eins sieben eins, fünf fünf fünf null eins zwei drei".length);
    expect(spokenLength("Am 22.12.2026", "de")).toBe("Am zweiundzwanzigsten Dezember zweitausendsechsundzwanzig".length);
    expect(spokenLength("Es sind 0 von 2.000.000 oder 105.", "pl")).toBe("Es sind null von zwei null null null null null null oder einhundertfünf.".length);
  });
});

describe("speechChunks", () => {
  const strip = (text: string) => text.replace(/\s+/g, "");
  const lengthOf = (text: string) => spokenLength(text, "de");
  const chunksOf = (text: string) => speechChunks(text, { lengthOf });
  const gapsOf = (chunks: string[], pace: Pace) => silences(chunks.map(lengthOf), pace).slice(1);

  it("is measured against what was heard: a long piece after a short one leaves five seconds of silence", () => {
    const [wait, gap] = silences([37, 279], MEASURED);
    expect(wait).toBe(1_500);
    expect(gap).toBeGreaterThan(5_000);
  });

  it.each(ANSWERS.map((answer) => [answer.slice(0, 40), answer] as const))("leaves no silence in: %s", (_name, answer) => {
    const chunks = chunksOf(answer);
    expect(strip(chunks.join(""))).toBe(strip(answer));
    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...gapsOf(chunks, MODEL))).toBeLessThanOrEqual(VOICE_PACE.maxSilenceMs);
    expect(Math.max(...gapsOf(chunks, MEASURED))).toBeLessThanOrEqual(VOICE_PACE.maxSilenceMs);
  });

  it("starts with the first sentence, or with the clause that ends first in one that is long", () => {
    for (const answer of ANSWERS) {
      const first = chunksOf(answer)[0]!;
      const [sentence, second] = sentencesOf(answer);
      expect([sentence, `${sentence} ${second}`, `${sentence} ${second!.slice(0, second!.indexOf(",") + 1)}`]).toContain(first);
    }
    const long = "Der Regionalzug nach Moosgrund fährt heute wegen einer Baustelle erst um neun Uhr ab, hält dafür aber nicht mehr an jedem Bahnhof und ist am Ende pünktlich.";
    expect(chunksOf(long)[0]).toBe("Der Regionalzug nach Moosgrund fährt heute wegen einer Baustelle erst um neun Uhr ab,");
  });

  // The one silence that is left: a voice that has said a few words, and a long sentence that offers no place to pause.
  it("keeps a sentence without a clause whole, and is quiet before it only when almost nothing was said yet", () => {
    const whole = "Der Termin mit Mira Lindqvist steht jetzt am Dienstag um 15 Uhr im Kalender deiner Werkstatt.";
    const text = `Das ist jetzt alles erledigt. ${whole} ${ANSWERS[5]}`;
    const chunks = chunksOf(text);
    expect(chunks[1]).toBe(whole);
    const [first, ...later] = gapsOf(chunks, MODEL);
    expect(first).toBeGreaterThan(VOICE_PACE.maxSilenceMs);
    expect(Math.max(...later)).toBeLessThanOrEqual(VOICE_PACE.maxSilenceMs);
  });

  it("is silent for longer only before a piece that offers no place to pause, whatever comes together", () => {
    const sentences = ANSWERS.flatMap((answer) => sentencesOf(answer));
    let silent = 0;
    let gapsSeen = 0;
    for (const [index, first] of sentences.entries()) {
      for (const [offset, second] of sentences.entries()) {
        const third = sentences[(index + offset) % sentences.length]!;
        const chunks = chunksOf(`${first} ${second} ${third}`);
        for (const [at, gap] of gapsOf(chunks, MODEL).entries()) {
          gapsSeen += 1;
          if (gap <= VOICE_PACE.maxSilenceMs) continue;
          silent += 1;
          expect(chunks[at + 1]!.slice(12, -1), chunks[at + 1]).not.toMatch(/[,;:] /);
        }
      }
    }
    expect(gapsSeen).toBeGreaterThan(1_500);
    expect(silent / gapsSeen).toBeLessThan(0.02);
  });

  // Figures are short to write: the voice needs three times as long for a phone number as for as many letters.
  it.each([
    ["Du erreichst die Werkstatt telefonisch. Die Nummer ist 0171 5550123, und die Zentrale hat die 030 12345678. Dort hilft man dir auch am Samstag.", 1_000, 700],
    ["Der Kredit ist nicht billig. Bei 247.500 € und 3,87 % zahlst du 1.283,55 € im Monat, über die ganzen 25 Jahre also rund 462.000 €. Eine höhere Anzahlung senkt beides.", 2_500, 700],
    // Nothing in its second sentence offers a place to pause before the comma.
    ["Ja, das geht noch heute. Der ICE 1587 fährt um 15:47 Uhr von Gleis 12, und du bist um 18:23 Uhr in Moosgrund. Soll ich dir den Platz reservieren?", 3_000, 1_300],
  ])("plans for the time figures take: %s", (answer, inModel, measured) => {
    const chunks = chunksOf(answer);
    const lengths = chunks.map(lengthOf);
    expect(lengths.join()).not.toBe(chunks.map((chunk) => chunk.length).join());
    expect(Math.max(...silences(lengths, MODEL).slice(1))).toBeLessThanOrEqual(inModel);
    expect(Math.max(...silences(lengths, MEASURED).slice(1))).toBeLessThanOrEqual(measured);
  });

  it("lets the pieces grow: whole sentences, as many as can be made in time, up to the longest piece", () => {
    const text = "Dieser Satz ist ein ganz normaler Satz mit etwas Inhalt. ".repeat(24).trim();
    const lengths = speechChunks(text).map((chunk) => chunk.length);
    expect(lengths[0]).toBe(56);
    expect(lengths.slice(0, 4)).toEqual([...lengths.slice(0, 4)].sort((a, b) => a - b));
    expect(Math.max(...lengths)).toBeGreaterThan(220);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(300);
    for (const chunk of speechChunks(text)) expect(chunk.endsWith(".")).toBe(true);
    expect(Math.max(...silences(lengths, MODEL).slice(1))).toBeLessThanOrEqual(VOICE_PACE.maxSilenceMs);
  });

  it("says a greeting together with the sentence after it, and no other sentence", () => {
    expect(speechChunks("Hallo! Hier ist die Antwort. Und hier geht es weiter.")[0]).toBe("Hallo! Hier ist die Antwort.");
    expect(speechChunks("Das ist der erste richtige Satz. Und hier kommt der zweite.")).toEqual([
      "Das ist der erste richtige Satz.",
      "Und hier kommt der zweite.",
    ]);
  });

  it("does not cut a day from its month, nor a row of days", () => {
    const text = `${"Wir treffen uns wie immer im alten Rathaus von Moosgrund ".repeat(2)}am 3., 4. und 5. Mai, wenn alle Zeit haben.`;
    expect(speechChunks(text, { firstMax: 118 }).some((chunk) => /3\.,$/.test(chunk))).toBe(false);
    // Each day of a row takes its ending from the "am" before the first.
    expect(speechChunks("Wir treffen uns am 3., 10., 17. und 24. Mai im alten Rathaus von Moosgrund und danach wie immer noch auf einen Tee bei Mira.")).toEqual([
      "Wir treffen uns am 3., 10., 17. und 24. Mai im alten Rathaus von Moosgrund",
      "und danach wie immer noch auf einen Tee bei Mira.",
    ]);
  });

  it("cuts a sentence longer than the limit at a clause or a word, keeping every character", () => {
    const long = `${"eins, zwei drei vier fünf sechs ".repeat(20)}Ende.`;
    const chunks = speechChunks(long, { firstMax: 80, max: 120 });
    expect(chunks[0]!.length).toBeLessThanOrEqual(80);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(120);
    expect(strip(chunks.join(""))).toBe(strip(long));
    const words = "wort ".repeat(100).trim();
    const pieces = speechChunks(words);
    for (const piece of pieces) expect(piece).toMatch(/^(?:wort ?)+$/);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(300);
    expect(strip(pieces.join(""))).toBe(strip(words));
    const unbroken = "x".repeat(700);
    expect(speechChunks(unbroken).join("")).toBe(unbroken);
    expect(speechChunks(unbroken, { lengthOf: (text) => text.length * 2 }).every((piece) => piece.length <= 150)).toBe(true);
  });
});

describe("piecesWithin", () => {
  it("fills pieces with whole sentences up to the limit", () => {
    expect(piecesWithin("Eins ist hier. Zwei ist da. Drei auch.", 28)).toEqual(["Eins ist hier. Zwei ist da.", "Drei auch."]);
    const pieces = piecesWithin("eins, zwei drei vier fünf sechs ".repeat(20), 60);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(60);
  });
});

describe("spokenOpening", () => {
  it("is the prose before the first thing to look at, and says that there is more", () => {
    const details = ["| Tag | Wert |\n| --- | --- |\n| Mo | 20 |", "Tag | Wert\n--- | ---\nMo | 20", "- Mehl\n- Eier", "1. Mehl\n2. Eier",
      "## Einzelheiten\nMehr dazu.", "**Einzelheiten**\nMehr dazu.", "Einzelheiten\n===\nMehr dazu.", "```js\nx\n```", "---\nMehr dazu."];
    for (const detail of details) {
      expect(spokenOpening(`Morgen wird es **sonnig**.\n\nEs bleibt trocken.\n\n${detail}`), detail)
        .toEqual({ text: "Morgen wird es sonnig. Es bleibt trocken.", rest: true });
      expect(spokenOpening(detail), detail).toEqual({ text: "", rest: true });
    }
  });

  it("is the whole answer when that is short prose", () => {
    expect(spokenOpening("**Ja.** Das geht am 22. Dezember.\n")).toEqual({ text: "Ja. Das geht am 22. Dezember.", rest: false });
    expect(spokenOpening("22. Dezember 2026 ist ein Dienstag.\n\n---\n")).toEqual({ text: "22. Dezember 2026 ist ein Dienstag.", rest: false });
    expect(spokenOpening("1. Dezember ist ein Dienstag.")).toEqual({ text: "1. Dezember ist ein Dienstag.", rest: false });
    expect(spokenOpening("**Das geht.**")).toEqual({ text: "Das geht.", rest: false });
    // A picture is seen, not read.
    expect(spokenOpening("Hier ist der Plan.\n\n![Plan](https://example.test/plan.png)")).toEqual({ text: "Hier ist der Plan.", rest: true });
    expect(spokenOpening("")).toEqual({ text: "", rest: false });
  });

  it("ends with a sentence after four of them or 420 characters", () => {
    expect(spokenOpening("Eins ist da. Zwei ist da.\n\nDrei ist da. Vier ist da. Fünf ist da."))
      .toEqual({ text: "Eins ist da. Zwei ist da. Drei ist da. Vier ist da.", rest: true });
    const sentence = `${"Das ist ein langer Satz ohne Ende ".repeat(5).trim()}.`;
    expect(spokenOpening(`${sentence} ${sentence} ${sentence}`)).toEqual({ text: `${sentence} ${sentence}`, rest: true });
    const endless = spokenOpening(`${"und noch ein Wort, ".repeat(40)}Ende.`);
    expect(endless.text.length).toBeLessThanOrEqual(420);
    expect(endless.text.length).toBeGreaterThan(300);
    expect(endless.rest).toBe(true);
  });

  it("does not stop at an announcement of what is only shown, unless that is all it says", () => {
    expect(spokenOpening("Du brauchst nicht viel. Das ist die Liste:\n\n- Mehl\n- Eier")).toEqual({ text: "Du brauchst nicht viel.", rest: true });
    expect(spokenOpening("Das ist die Liste:\n\n- Mehl\n- Eier")).toEqual({ text: "Das ist die Liste:", rest: true });
  });

  it("joins a wrapped line and ends one that stands alone", () => {
    expect(spokenOpening("Der Zug fährt\num neun Uhr.")).toEqual({ text: "Der Zug fährt um neun Uhr.", rest: false });
    expect(spokenOpening("Gute Fahrt\nMira")).toEqual({ text: "Gute Fahrt. Mira.", rest: false });
  });
});

describe("a check's note after the answer", () => {
  const NOTE = "⚠️ **Die Prüfung hat diese Antwort beanstandet.** Diese Sätze ließen sich nicht belegen:\n- „Die Lieferung kostet 6,90 Euro.“";
  const WARNING = "⚠️ **Achtung!** Das Ventil steht unter Druck. Öffne es nie ohne Handschuhe.";
  const LONG = "Löse die Schrauben. Nimm den Deckel ab. Zieh den Stecker. Prüfe die Dichtung.";
  const captionOf = (answer: string) => spokenOpening(answer, { notes: true });

  it("is said in its first sentence, whatever else is left out", () => {
    expect(captionOf(`Das kostet 86 Euro.\n\n${NOTE}`)).toEqual({ text: "Das kostet 86 Euro. Die Prüfung hat diese Antwort beanstandet.", rest: true });
    expect(captionOf(`Das kostet 86 Euro.\n\n- Ware\n- Versand\n\n${NOTE}`)).toEqual({ text: "Das kostet 86 Euro. Die Prüfung hat diese Antwort beanstandet.", rest: true });
    expect(captionOf("Das kostet 86 Euro.\n\n⚠️ **Nicht gespeichert: `a.md`.**")).toEqual({ text: "Das kostet 86 Euro. Nicht gespeichert: a.md.", rest: false });
    expect(captionOf(NOTE)).toEqual({ text: "Die Prüfung hat diese Antwort beanstandet.", rest: true });
    expect(captionOf(`Es ist da.\r\n\r\n${NOTE}\r\n\r\n⚠️ **Nicht alles ist geprüft.**\r\n`).text)
      .toBe("Es ist da. Die Prüfung hat diese Antwort beanstandet. Nicht alles ist geprüft.");
  });

  it("counts among the few sentences, and the answer keeps one", () => {
    const { text, rest } = captionOf(`Eins ist da. Zwei ist da. Drei ist da. Vier ist da.\n\n⚠️ **Nicht alles ist geprüft.**`);
    expect([text, rest]).toEqual(["Eins ist da. Zwei ist da. Drei ist da. Nicht alles ist geprüft.", true]);
    expect(captionOf(`Es ist da.\n\n${Array.from({ length: 5 }, (_, at) => `⚠️ **Punkt ${at} fehlt.**`).join("\n\n")}`).text).toMatch(/^Es ist da\. Punkt 0 fehlt\./);
    expect(captionOf(`${"und noch ein Wort, ".repeat(40)}Ende.\n\n${NOTE}`).text.length).toBeLessThanOrEqual(421);
  });

  it("is said to its end when all of it is short enough", () => {
    expect(captionOf(`Löse die Schrauben am Deckel.\n\n${WARNING}`)).toEqual({ text: "Löse die Schrauben am Deckel. Achtung! Das Ventil steht unter Druck. Öffne es nie ohne Handschuhe.", rest: false });
    expect(captionOf("Das geht.\n\n⚠️ **Das Ventil steht unter Druck.** Trage Handschuhe.")).toEqual({ text: "Das geht. Das Ventil steht unter Druck. Trage Handschuhe.", rest: false });
  });

  it("says that it is all there is to say of an answer that opens with a table", () => {
    const table = "| Ware | Preis |\n|---|---|\n| Kabel | 9 € |";
    expect(captionOf(`${table}\n\n${NOTE}`)).toEqual({ text: "Die Prüfung hat diese Antwort beanstandet.", rest: true, onlyNotes: true });
    expect(captionOf(table)).toEqual({ text: "", rest: true });
  });

  it("is none in the middle of an answer, or without a sentence of its own", () => {
    expect(captionOf(`⚠️ **Das ist nicht belegt.** Die Lieferung kostet 6,90 Euro.\n\nDas kostet 86 Euro.`).text).toBe("Das ist nicht belegt. Die Lieferung kostet 6,90 Euro. Das kostet 86 Euro.");
    expect(captionOf("Das geht.\n\n⚠️ **Achtung:** nur bei Tag.").text).toBe("Das geht. Achtung: nur bei Tag.");
  });

  it("is said with its next sentence when its first is a word or two: that is the assistant's own warning", () => {
    expect(captionOf(`${LONG}\n\n${WARNING}`)).toEqual({ text: "Löse die Schrauben. Nimm den Deckel ab. Zieh den Stecker. Achtung! Das Ventil steht unter Druck.", rest: true });
  });

  // In a chat a check's note stands above the answer, and what ends it in bold is the assistant's own.
  it("is no note in a chat, where the voice says the answer to its end", () => {
    expect(spokenOpening(`Löse die Schrauben am Deckel.\n\n${WARNING}`)).toEqual({ text: "Löse die Schrauben am Deckel. Achtung! Das Ventil steht unter Druck. Öffne es nie ohne Handschuhe.", rest: false });
    expect(spokenOpening("| Ware | Preis |\n|---|---|\n| Kabel | 9 € |\n\n⚠️ **Die Preise sind ohne Gewähr.** Sie sind vom November.")).toEqual({ text: "", rest: true });
  });
});

describe("short or summarised", () => {
  it("reads a few sentences in full and summarises a long answer", () => {
    expect(isShortForSpeech("Es ist sonnig. Morgen regnet es.")).toBe(true);
    expect(isShortForSpeech("Satz eins. Satz zwei. Satz drei. Satz vier. Satz fünf.")).toBe(false);
    expect(isShortForSpeech("x".repeat(500))).toBe(false);
  });

  it("takes the opening sentences when no summary could be made", () => {
    expect(leadSentences("Eins ist hier. Zwei ist da. Drei auch.", 2)).toBe("Eins ist hier. Zwei ist da.");
    expect(leadSentences(`${"a".repeat(318)}. Kurz.`, 2, 320)).toBe(`${"a".repeat(318)}.`);
    expect(sentencesOf("Gut. Wirklich? Ja!")).toEqual(["Gut.", "Wirklich?", "Ja!"]);
  });
});
