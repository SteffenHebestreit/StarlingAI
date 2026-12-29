import { describe, expect, it } from "vitest";
import { englishDigitRows, germanNumbersInWords } from "./numberWords";
import { startsWithDate, toSpokenForm } from "./spokenForm";

/** Each pair is what is written and what the voice is given. */
type Pairs = ReadonlyArray<readonly [written: string, spoken: string]>;

/**
 * The numbers themselves become words in numberWords.ts, which has its own tests. Here they are written
 * in digits, so that a pair shows what becomes of the words around them.
 */
function withNumbersSaid(text: string, language: string): string {
  return language === "de" ? germanNumbersInWords(text) : language === "en" ? englishDigitRows(text) : text;
}

function expectSpoken(language: string, pairs: Pairs): void {
  for (const [written, inDigits] of pairs) {
    const spoken = withNumbersSaid(inDigits, language);
    expect(toSpokenForm(written, language), written).toBe(spoken);
    // Text that has been through this once is not changed again.
    expect(toSpokenForm(spoken, language), `again: ${spoken}`).toBe(spoken);
  }
}

function expectUnchanged(language: string, texts: readonly string[]): void {
  for (const text of texts) expect(toSpokenForm(text, language), text).toBe(withNumbersSaid(text, language));
}

/** The service cuts a text here and says the parts apart. */
const CUT = /[.!?;:]\s+\S/;

describe("German", () => {
  it("leaves nothing to cut at in the sentence that came out in four fragments", () => {
    const spoken = toSpokenForm("Der Termin ist am 22. Dezember um 15 Uhr, z. B. mit der Linie 4.", "de");
    expect(spoken).toBe("Der Termin ist am zweiundzwanzigsten Dezember um fünfzehn Uhr, zum Beispiel mit der Linie vier.");
    expect(spoken).not.toMatch(CUT);
  });

  it("says a day of the month with the ending its place in the sentence gives it", () => {
    expectSpoken("de", [
      ["Der 22. Dezember ist ein Dienstag.", "Der zweiundzwanzigste Dezember ist ein Dienstag."],
      ["Heute ist laut Kalender der 22. Dezember.", "Heute ist laut Kalender der zweiundzwanzigste Dezember."],
      ["22. Dezember 2026", "Zweiundzwanzigster Dezember 2026"],
      ["Heute ist Dienstag, 22. Dezember.", "Heute ist Dienstag, zweiundzwanzigster Dezember."],
      ["Wir treffen uns am Dienstag, 22. Dezember.", "Wir treffen uns am Dienstag, zweiundzwanzigsten Dezember."],
      ["Wir treffen uns am Dienstag, den 1. Januar.", "Wir treffen uns am Dienstag, den ersten Januar."],
      ["Bis 3. Mai und seit dem 7. April.", "Bis dritten Mai und seit dem siebten April."],
      ["Am kommenden 3. Januar.", "Am kommenden dritten Januar."],
      ["Vom 3. bis 5. Mai und am 8., 16. und 30. Juni.", "Vom dritten bis fünften Mai und am achten, sechzehnten und dreißigsten Juni."],
      ["Am 3.-5. Mai oder am 3./4. Mai.", "Am dritten bis fünften Mai oder am dritten und vierten Mai."],
      ["Er kommt am 22. Dez. um 9 Uhr und am 3. Jan.", "Er kommt am zweiundzwanzigsten Dezember um 9 Uhr und am dritten Januar."],
      ["Wir sehen uns am 22. um neun.", "Wir sehen uns am zweiundzwanzigsten um neun."],
      ["Wir sehen uns am 22. Dann reden wir.", "Wir sehen uns am zweiundzwanzigsten. Dann reden wir."],
      ["Das reicht bis zum 31.", "Das reicht bis zum einunddreißigsten."],
    ]);
  });

  it("gives a day after its weekday the case the weekday has", () => {
    expectSpoken("de", [
      ["Ich habe den Termin auf Dienstag, 22. Dezember verschoben.", "Ich habe den Termin auf Dienstag, zweiundzwanzigsten Dezember verschoben."],
      ["Der Termin ist für Dienstag, 22. Dezember, eingetragen.", "Der Termin ist für Dienstag, zweiundzwanzigsten Dezember, eingetragen."],
      ["Am kommenden Dienstag, 22. Dezember, um 15 Uhr.", "Am kommenden Dienstag, zweiundzwanzigsten Dezember, um 15 Uhr."],
      ["Nächsten Dienstag, 22. Dezember.", "Nächsten Dienstag, zweiundzwanzigsten Dezember."],
      ["Der kommende Dienstag, 22. Dezember, ist frei.", "Der kommende Dienstag, zweiundzwanzigster Dezember, ist frei."],
      ["Verschoben von Di., 22.12. auf Mi., 23.12. um neun.", "Verschoben von Dienstag, zweiundzwanzigsten Dezember auf Mittwoch, dreiundzwanzigsten Dezember um neun."],
    ]);
  });

  it("keeps the period of a day that ends its sentence, unless a noun follows that is counted", () => {
    expectSpoken("de", [
      ["Dein nächster Termin ist am 22. Soll ich dich erinnern?", "Dein nächster Termin ist am zweiundzwanzigsten. Soll ich dich erinnern?"],
      ["Der Kurs läuft bis zum 24. Brauchst du die Adresse?", "Der Kurs läuft bis zum vierundzwanzigsten. Brauchst du die Adresse?"],
      ["Es geht am 3. Holen wir ihn ab?", "Es geht am dritten. Holen wir ihn ab?"],
      ["Die Frist endet am 31. Leider ist das ein Samstag.", "Die Frist endet am einunddreißigsten. Leider ist das ein Samstag."],
      ["Wir sehen uns am 22. Mira kommt auch.", "Wir sehen uns am zweiundzwanzigsten. Mira kommt auch."],
      ["Wir sehen uns am 22. Frohe Feiertage!", "Wir sehen uns am zweiundzwanzigsten. Frohe Feiertage!"],
      ["Er läuft bis zum 24. Mira kommt auch.", "Er läuft bis zum vierundzwanzigsten. Mira kommt auch."],
      ["Am 3. Tag, am 1. Weihnachtstag, zum 30. Geburtstag, vom 2. Stock.", "Am dritten Tag, am ersten Weihnachtstag, zum dreißigsten Geburtstag, vom zweiten Stock."],
      ["Wir sehen uns am 3. Mira kommt auch.", "Wir sehen uns am dritten. Mira kommt auch."],
      ["Mira wurde zum 2. Bürgermeister gewählt.", "Mira wurde zum zweiten Bürgermeister gewählt."],
      ["Wir fahren zum 14. Kongress nach Moosgrund.", "Wir fahren zum vierzehnten Kongress nach Moosgrund."],
      ["Am 14. Tag regnet es.", "Am vierzehnten Tag regnet es."],
      ["Wir warten am 3. Bahnhof auf dich.", "Wir warten am dritten Bahnhof auf dich."],
      ["Am 2. Bahnhof steht ein Bus.", "Am zweiten Bahnhof steht ein Bus."],
      ["Er hat am 2. Entwurf gearbeitet und geschlafen.", "Er hat am zweiten Entwurf gearbeitet und geschlafen."],
      ["Der Termin am 22. 15 Uhr steht.", "Der Termin am zweiundzwanzigsten 15 Uhr steht."],
      ["Wir sehen uns am 22. 5 Leute kommen.", "Wir sehen uns am zweiundzwanzigsten. 5 Leute kommen."],
      ["Wir sehen uns am 3. Testlauf.", "Wir sehen uns am dritten Testlauf."],
    ]);
    expectUnchanged("de", ["Wie wäre der 22. Soll ich ihn eintragen?", "Nimm die 22. Fährst du mit?"]);
  });

  it("says an ordinal after the word that shows it to be one", () => {
    expectSpoken("de", [
      ["Das ist der 3. Platz.", "Das ist der dritte Platz."],
      ["In der 2. Woche, während der 1. Halbzeit.", "In der zweiten Woche, während der ersten Halbzeit."],
      ["Das Ergebnis der 3. Runde steht fest.", "Das Ergebnis der dritten Runde steht fest."],
      ["Jeder 3. Kunde kommt aus jeder 7. Stadt.", "Jeder dritte Kunde kommt aus jeder siebten Stadt."],
      ["Das 3. Quartal war gut, im 4. Quartal geht es weiter.", "Das dritte Quartal war gut, im vierten Quartal geht es weiter."],
      ["Zum 1. Mal, beim 100. Versuch.", "Zum ersten Mal, beim hundertsten Versuch."],
      ["Eine 2. Runde, ihre 3. Reise, mit seiner 8. Tour.", "Eine zweite Runde, ihre dritte Reise, mit seiner achten Tour."],
      ["Im 19. Jh. war das so.", "Im neunzehnten Jahrhundert war das so."],
      ["Die 21. und die 101. Ausgabe.", "Die einundzwanzigste und die hunderterste Ausgabe."],
    ]);
  });

  it("takes the ending after \"der\" from the noun that follows", () => {
    expectSpoken("de", [
      ["Ist der 2. Termin schon bestätigt?", "Ist der zweite Termin schon bestätigt?"],
      ["Ist der 24. für dich okay?", "Ist der vierundzwanzigste für dich okay?"],
      ["Ist der 24. wegen Arbeit belegt?", "Ist der vierundzwanzigste wegen Arbeit belegt?"],
      ["Er fuhr mit der 2. Crew.", "Er fuhr mit der zweiten Crew."],
      ["Im Januar startet in Moosgrund der 2. Bauabschnitt.", "Im Januar startet in Moosgrund der zweite Bauabschnitt."],
      ["Am Freitag ist um 15 Uhr der 3. Kurs.", "Am Freitag ist um 15 Uhr der dritte Kurs."],
      ["Karl der 5. war Kaiser.", "Karl der fünfte war Kaiser."],
      ["In der 2. und der 3. Woche.", "In der zweiten und der dritten Woche."],
      ["Sie gehört der 2. Gruppe an.", "Sie gehört der zweiten Gruppe an."],
      ["Die Teilnehmer der 2. und 3. Runde.", "Die Teilnehmer der zweiten und dritten Runde."],
      ["Der 2. und 3. Termin fallen aus.", "Der zweite und dritte Termin fallen aus."],
      ["Das Ergebnis der 3. großen Playoff-Runde.", "Das Ergebnis der dritten großen Playoff-Runde."],
      ["Der 2. Name, der 3. Sprung, der 1. Start, der 2. Vorsitzende.", "Der zweite Name, der dritte Sprung, der erste Start, der zweite Vorsitzende."],
      ["Beginn der 2. Phase, Ende der 3. Liga, Sieg der 2. Läuferin, Teil der 1. Instanz.", "Beginn der zweiten Phase, Ende der dritten Liga, Sieg der zweiten Läuferin, Teil der ersten Instanz."],
    ]);
  });

  it("does not take a number at the end of a sentence for an ordinal, nor one that nothing marks as such", () => {
    expectUnchanged("de", [
      "Es waren 22. Dann ging er.",
      "Es waren 22. Moosgrund hat gewonnen.",
      "Nimm die 22. Dann bist du gleich da.",
      "Das steht auf Seite 3. Danach kommt nichts mehr.",
      "Sie wohnt in Zimmer 12.",
      "Im Jahr 2025. Der Rest folgt.",
      "Es gibt 5 Karten und 22. Moosgrund hat keine.",
    ]);
  });

  it("says a date in figures, and leaves versions, chapters and addresses alone", () => {
    expectSpoken("de", [
      ["Am 22.12.2026 geht es los.", "Am zweiundzwanzigsten Dezember 2026 geht es los."],
      ["Stand 01.03.2026.", "Stand erster März 2026."],
      ["Am 22.12. geht es los, vom 22.12. bis 24.12. ist zu.", "Am zweiundzwanzigsten Dezember geht es los, vom zweiundzwanzigsten Dezember bis vierundzwanzigsten Dezember ist zu."],
      ["Geöffnet vom 2.1.-4.1. und dann nicht mehr.", "Geöffnet vom zweiten Januar bis vierten Januar und dann nicht mehr."],
      ["Zu vom 22.12.2026-24.12.2026.", "Zu vom zweiundzwanzigsten Dezember 2026 bis vierundzwanzigsten Dezember 2026."],
      ["Montag, den 21.12., um neun.", "Montag, den einundzwanzigsten Dezember, um neun."],
      ["Es beginnt am 22.12. Danach ist Pause.", "Es beginnt am zweiundzwanzigsten Dezember. Danach ist Pause."],
    ]);
    expectUnchanged("de", [
      "Version 2.3",
      "Ich nutze Version 2.3. Dann kam 2.4.",
      "Ab 2.3. Danach kam lange nichts.",
      "Ubuntu 24.04.1 läuft.",
      "Installiert ist Version 3.12.2026.",
      "Die Adresse ist 192.0.2.17 und der Port 8080.",
      "Nimm 10.12.20.26 oder 10.0.0.1. Dann geht es.",
      "Am 32.13.2026 geht nichts.",
    ]);
  });

  it("says times and spans of time", () => {
    expectSpoken("de", [
      ["Um 15:30 Uhr oder um 15:00 Uhr.", "Um 15 Uhr 30 oder um 15 Uhr."],
      ["Um 8:05 und um 15.45 Uhr.", "Um 8 Uhr 5 und um 15 Uhr 45."],
      ["Offen 10-12 Uhr und 15:30–17:00 Uhr.", "Offen 10 bis 12 Uhr und 15 Uhr 30 bis 17 Uhr."],
      ["Von 22:00 bis 6:30 Uhr, zwischen 9 und 11:15 Uhr.", "Von 22 Uhr bis 6 Uhr 30, zwischen 9 und 11 Uhr 15."],
      ["Der Kurs geht von 15:30-17:00.", "Der Kurs geht von 15 Uhr 30 bis 17 Uhr."],
      ["Montag 9 – 12 Uhr, Kurs 15:30 – 17 Uhr, Treffen 9:00 Uhr - 10:00 Uhr.", "Montag 9 bis 12 Uhr, Kurs 15 Uhr 30 bis 17 Uhr, Treffen 9 Uhr bis 10 Uhr."],
      ["Linie 4 – 9:15 Uhr ab Moosgrund.", "Linie 4 – 9 Uhr 15 ab Moosgrund."],
    ]);
    expectUnchanged("de", ["Termin 2 – 15 Uhr.", "Linie 4 – 9 Uhr ab Moosgrund.", "Zwischen 9 Uhr und 11 Uhr."]);
    expectUnchanged("de", [
      "Das Spiel endete 3:2.",
      "Das Bild hat 16:10 oder 16:09.",
      "Der Film dauert um 1:30 Stunden.",
      "Die Laufzeit ist 4:30 Minuten.",
      "Gestoppt um 15:30:20 von Hand.",
      "Um 25:10 Uhr ist nie.",
    ]);
  });

  it("writes out units and prices without changing the number", () => {
    expectSpoken("de", [
      ["Es sind 5 km, 12 %, 12%, 1,80 m und 3 kg.", "Es sind 5 Kilometer, 12 Prozent, 12 Prozent, 1,80 Meter und 3 Kilogramm."],
      ["Bei 22 °C, -5 °C und +3 °C.", "Bei 22 Grad, minus 5 Grad und plus 3 Grad."],
      ["Mit 50 km/h über 10-12 km.", "Mit 50 Kilometer pro Stunde über 10 bis 12 Kilometer."],
      ["Es dauert 1 h oder 2 h.", "Es dauert 1 Stunde oder 2 Stunden."],
      ["Es dauert 10 Min. zu Fuß.", "Es dauert 10 Minuten zu Fuß."],
      ["Es dauert 10 Min. Dann bist du da.", "Es dauert 10 Minuten. Dann bist du da."],
      ["Das kostet 19,99 €, 5 €, 5,00 € oder 0,99 €.", "Das kostet 19 Euro 99, 5 Euro, 5 Euro oder 99 Cent."],
      ["Das sind 1.299,00 € für 1.200 km.", "Das sind 1299 Euro für 1200 Kilometer."],
      ["Es kostet 0,35 €/kWh und 12,05 €/Monat.", "Es kostet 35 Cent pro Kilowattstunde und 12 Euro 5 pro Monat."],
      ["Es sind 1,5 Mio. € oder 1 Mrd. Euro.", "Es sind 1,5 Millionen Euro oder 1 Milliarde Euro."],
    ]);
    expectUnchanged("de", [
      "Das macht 3,50. Dann kommt Trinkgeld dazu.",
      "Ruf an unter +49 171 5550123 oder 030 1234-5678.",
      "Ruf an unter 0171 555 01 22. Dann reden wir.",
      "Mit 5G, 4K, 3D, einem 5-km-Lauf und dem 100 m-Lauf.",
      "Im Jahr 2025 kamen 12.000 Leute.",
      "Der Wert ist 3-2 % zu hoch.",
    ]);
  });

  it("reads a dash as a span only between two amounts, not after the number of something", () => {
    expectSpoken("de", [
      ["Tag 1 – 25 km von Moosgrund nach Birkenau.", "Tag 1 – 25 Kilometer von Moosgrund nach Birkenau."],
      ["Variante 1 – 49 €.", "Variante 1 – 49 Euro."],
      ["Option 2 - 15 € im Monat.", "Option 2 - 15 Euro im Monat."],
      ["Tag 3 – 2 km.", "Tag 3 – 2 Kilometer."],
      ["Von 5 – 7 km", "Von 5 bis 7 Kilometer"],
      ["Etwa 5 - 7 km.", "Etwa 5 bis 7 Kilometer."],
      ["Es werden 3 – 5 °C.", "Es werden 3 bis 5 Grad."],
      ["Dauer: 3 – 5 h.", "Dauer, 3 bis 5 Stunden."],
    ]);
  });

  it("reads two amounts with a dash between them as one span", () => {
    expectSpoken("de", [
      ["Es kostet 10€-20€.", "Es kostet 10 bis 20 Euro."],
      ["Es kostet 19,90€-29,90€.", "Es kostet 19 Euro 90 bis 29 Euro 90."],
      ["Preis 10 € – 19,90 €.", "Preis 10 Euro bis 19 Euro 90."],
      ["Es werden 5%-10% mehr.", "Es werden 5 bis 10 Prozent mehr."],
      ["Heute 20°C-25°C und 5km-10km.", "Heute 20 bis 25 Grad und 5 bis 10 Kilometer."],
      ["Eintritt 5 € – 10 km entfernt.", "Eintritt 5 Euro – 10 Kilometer entfernt."],
      ["Nachts -5–3 °C, (-5 °C) am Morgen.", "Nachts minus 5 bis 3 Grad, (minus 5 Grad) am Morgen."],
      ["Es sind 1.200-1.500 € oder 1.299 Euro.", "Es sind 1200 bis 1500 Euro oder 1299 Euro."],
    ]);
    expectUnchanged("de", ["Es kostet 20€-10€.", "Zone (A)-5 km."]);
  });

  it("takes an m for minutes after hours, and for no metres after a currency", () => {
    expectSpoken("de", [
      ["Der Flug dauert 2h 30m.", "Der Flug dauert 2 Stunden 30 Minuten."],
      ["Er fährt 1h30m oder 1 h 5 min.", "Er fährt 1 Stunde 30 Minuten oder 1 Stunde 5 Minuten."],
      ["Das Lied dauert 3m 20s.", "Das Lied dauert 3 Minuten 20 Sekunden."],
    ]);
    expectUnchanged("de", ["Der Umsatz stieg auf $5m im Jahr, dann auf £ 6m."]);
  });

  it("names the days of the week that stand short beside a time or another day", () => {
    expectSpoken("de", [
      ["Offen Mo. 9 bis 17 Uhr und Sa. 10 bis 12 Uhr.", "Offen Montag 9 bis 17 Uhr und Samstag 10 bis 12 Uhr."],
      ["Mo.–Fr. 9–17 Uhr, Mo-Mi 10-12 Uhr.", "Montag bis Freitag 9 bis 17 Uhr, Montag bis Mittwoch 10 bis 12 Uhr."],
      ["Mo., Mi. und Fr. ist Training, Montag-Freitag offen.", "Montag, Mittwoch und Freitag ist Training, Montag bis Freitag offen."],
      ["Das Treffen ist Fr. Abend.", "Das Treffen ist Freitag Abend."],
      ["Am Fr. Mittag treffen wir uns.", "Am Freitag Mittag treffen wir uns."],
      ["Wir sehen uns am Mo. Dann reden wir.", "Wir sehen uns am Montag. Dann reden wir."],
      ["Fr. Lindqvist kommt Montag und Fr. Berg nie.", "Frau Lindqvist kommt Montag und Frau Berg nie."],
    ]);
    expectUnchanged("de", ["Ja, so. 9 Uhr passt.", "So. Das war es.", "So 9 Leute."]);
  });

  it("writes out abbreviations, and keeps the period that also ends the sentence", () => {
    expectSpoken("de", [
      ["Z. B. so, d.h. anders, u. a. hier.", "Zum Beispiel so, das heißt anders, unter anderem hier."],
      ["Dr. Lindqvist bzw. Prof. Berg kommt ggf. mit.", "Doktor Lindqvist beziehungsweise Professor Berg kommt gegebenenfalls mit."],
      ["Nr. 5 auf S. 12, max. 3 Stück, inkl. Versand.", "Nummer 5 auf Seite 12, maximal 3 Stück, inklusive Versand."],
      ["Äpfel, Birnen usw. Dann noch Brot.", "Äpfel, Birnen und so weiter. Dann noch Brot."],
      ["Äpfel usw. sind da, Brot etc.", "Äpfel und so weiter sind da, Brot et cetera."],
      ["Hauptstr. 5 und Moosgrunder Str. 12.", "Hauptstraße 5 und Moosgrunder Straße 12."],
      ["Es schreibt J. R. Berg.", "Es schreibt J. R. Berg."],
      ["Ein Brief von J. R. Berg.", "Ein Brief von J R Berg."],
      ["Mira und J. Berg kommen.", "Mira und J Berg kommen."],
      // A line that ended with a short form has a second period of its own (speechText.ts).
      ["Nimm Vitamin C.. Mehl ist da.", "Nimm Vitamin C. Mehl ist da."],
      ["Max. 2 Jahre, Preis: Max. 5 €.", "Maximal 2 Jahre, Preis, Maximal 5 Euro."],
      ["§ 5 Abs. 3 S. 2 BGB und Art. 6 DSGVO; der Art. 3 GG.", "§ 5 Absatz 3 Satz 2 BGB und Artikel 6 DSGVO, der Artikel 3 GG."],
      ["Das kostet 12 € inkl.", "Das kostet 12 Euro inklusive."],
      ["Dabei sind Mira u. a. Danach gibt es Kuchen.", "Dabei sind Mira unter anderem. Danach gibt es Kuchen."],
      ["D. h. Sie kommen ggf.", "Das heißt Sie kommen gegebenenfalls."],
      ["Die Berg GmbH & Co. KG am Hbf. hat zu.", "Die Berg GmbH & Co KG am Hauptbahnhof hat zu."],
      ["Treffpunkt ist der Hbf. Mira kommt auch.", "Treffpunkt ist der Hauptbahnhof. Mira kommt auch."],
    ]);
    expectUnchanged("de", [
      "Nimm Vitamin C. Moosgrund liegt im Norden.",
      "Sein Name ist Max. Er ist 5.",
      "Das ist sie, Frau Dr. Sie kommt später.",
      "Das geht nur per Post.",
      "Mein Hund heißt Max. 2 Jahre ist er alt.",
      "Es gibt viele Fälle dieser Art. 3 davon sind gelöst.",
      "Das ist neuer Art. 3 davon gibt es.",
      "Ich habe es in Größe S. 5 Stück sind da.",
      "Zur Auswahl stehen A und B. Variante B ist günstiger.",
      "Karotten enthalten Vitamin A und C. Milch enthält Calcium.",
      "Der Weg geht von A nach B. Moosgrund liegt daneben.",
      "Richtig ist B. Moosgrund ist falsch.",
    ]);
  });

  it("goes on after a colon or semicolon as after a comma, but not inside a number or at the end", () => {
    expectSpoken("de", [
      ["Achtung: das ist wichtig; also aufpassen.", "Achtung, das ist wichtig, also aufpassen."],
      ["Also ... ich weiß nicht.", "Also … ich weiß nicht."],
    ]);
    expectUnchanged("de", ["Das ist die Liste:", "Das Verhältnis ist 3: 2.", "Siehe https://example.test:8080/a."]);
  });
});

describe("German, what the public test sentences showed", () => {
  it("says a date written by a machine or with a zero as a date, and a file's name as it is", () => {
    expectSpoken("de", [
      ["Von 2026-10-11 bis 2026-10-14.", "Von elften Oktober 2026 bis vierzehnten Oktober 2026."],
      ["Versandt: 09.10., geliefert: 11.10.", "Versandt, neunter Oktober, geliefert, elfter Oktober."],
      ["Version: 2.3. Danach 11.10.", "Version, 2.3. Danach 11.10."],
    ]);
    expectUnchanged("de", ["Die Datei heißt bericht-2026-10-11.pdf."]);
  });

  it("gives an ordinal the ending of its noun where no article shows one", () => {
    expectSpoken("de", [
      ["Das ist unser 10. Jubiläum, ihr 3. Versuch und sein 2. Haus.", "Das ist unser zehntes Jubiläum, ihr dritter Versuch und sein zweites Haus."],
      ["Ein 2. Versuch lohnt sich.", "Ein zweiter Versuch lohnt sich."],
      ["Musterweg 3, 2. Stock.", "Musterweg 3, zweiter Stock."],
      ["Musterweg 3, 3. Etage.", "Musterweg 3, dritte Etage."],
      ["2. Halbjahr: mehr Umsatz in 3. Generation.", "Zweites Halbjahr, mehr Umsatz in dritter Generation."],
      ["Dienstag, den 17. Dann seit dem 3.", "Dienstag, den siebzehnten. Dann seit dem dritten."],
    ]);
    // A small letter goes on with the sentence: the period would cut it in two.
    expectSpoken("de", [
      ["Er kam als 3. ins Ziel.", "Er kam als 3 ins Ziel."],
      ["Das steht in Kapitel 2.3. und 2.4 noch einmal.", "Das steht in Kapitel 2.3 und 2.4 noch einmal."],
      ["Der Wechsel von 2.3. auf 2.4. ist einfach.", "Der Wechsel von 2.3 auf 2.4 ist einfach."],
    ]);
  });

  it("says a dash that stays between two numbers as a pause, neither as a minus nor as a span", () => {
    // Written out here: the numbers' own code decides on the dash as well.
    for (const [written, spoken] of [
      ["Tag 1 – 25 km von Moosgrund nach Birkenau.", "Tag eins – fünfundzwanzig Kilometer von Moosgrund nach Birkenau."],
      ["Termin 2 – 15 Uhr.", "Termin zwei – fünfzehn Uhr."],
      ["Eintritt 5 € – 10 km entfernt.", "Eintritt fünf Euro – zehn Kilometer entfernt."],
      ["Von 5 – 7 km oder 10-12 Minuten.", "Von fünf bis sieben Kilometer oder zehn bis zwölf Minuten."],
    ] as const) expect(toSpokenForm(written, "de")).toBe(spoken);
  });

  it("writes out streets, titles and units it did not know", () => {
    expectSpoken("de", [
      ["In der Eichenstr. gibt es zwei Läden.", "In der Eichenstraße gibt es zwei Läden."],
      ["Er wohnt in der Eichenstr. Das ist weit.", "Er wohnt in der Eichenstraße. Das ist weit."],
      ["Hr. und Fr. Lindqvist, Kpt. Berg", "Herr und Frau Lindqvist, Kapitän Berg"],
      ["Das kostet 240 Tsd. € inkl. MwSt.", "Das kostet 240 Tausend Euro inklusive Mehrwertsteuer."],
      ["5 Mio. US$, 3 ct, 25 CHF und € 9,50", "5 Millionen Dollar, 3 Cent, 25 Franken und 9 Euro 50"],
      ["Artikel Nr. A12 kommt vorauss. am 3. Mai.", "Artikel Nummer A12 kommt voraussichtlich am dritten Mai."],
    ]);
  });
});

describe("German, with every number in words", () => {
  /** Written out here, for what the text around a number does to the number itself. */
  function expectSaid(pairs: Pairs): void {
    for (const [written, spoken] of pairs) expect(toSpokenForm(written, "de"), written).toBe(spoken);
  }

  it("says an amount of a million and more as one number, whatever its unit", () => {
    expectSaid([
      ["Das Haus kostet 1.200.000 €.", "Das Haus kostet eine Million zweihunderttausend Euro."],
      ["Es sind 1.250.000-1.500.000 €.", "Es sind eine Million zweihundertfünfzigtausend bis eine Million fünfhunderttausend Euro."],
      ["Der Preis ist 1.200.000 CHF oder CHF 25.", "Der Preis ist eine Million zweihunderttausend Franken oder fünfundzwanzig Franken."],
      ["Der Preis ist € 1.200.000.", "Der Preis ist eine Million zweihunderttausend Euro."],
      ["Es sind 2.000.001,50 €.", "Es sind zwei Millionen eins Euro fünfzig."],
      ["Es sind 1200000 km.", "Es sind eine Million zweihunderttausend Kilometer."],
      ["Die Kundennummer ist 1234567.", "Die Kundennummer ist eins zwei drei vier fünf sechs sieben."],
      ["Es sind 150 Millionen km und 9,5 Bio. km.", "Es sind einhundertfünfzig Millionen Kilometer und neun Komma fünf Billionen Kilometer."],
    ]);
  });

  it("joins thousands with a space between them, and no two numbers that only stand together", () => {
    expectSaid([
      ["Das kostet 10 000 € oder 1 500 €.", "Das kostet zehntausend Euro oder fünfzehnhundert Euro."],
      ["Das kostet 10\u00a0000\u00a0€ oder 1\u202f250\u202f000 €.", "Das kostet zehntausend Euro oder eine Million zweihundertfünfzigtausend Euro."],
      ["Es sind 25 000 Einwohner und 10\u202f500 Gäste.", "Es sind fünfundzwanzigtausend Einwohner und zehntausendfünfhundert Gäste."],
      ["Es kostet 1 000-2 000 €.", "Es kostet eintausend bis zweitausend Euro."],
      ["Ruf an unter 0221-555 000.", "Ruf an unter null zwei zwei eins, fünf fünf fünf, null null null."],
      ["Ruf an unter 0221\u00a05550132.", "Ruf an unter null zwei zwei eins, fünf fünf fünf null eins drei zwei."],
      ["Zimmer 12 120 Euro.", "Zimmer zwölf einhundertzwanzig Euro."],
      ["Tag 1 500 km.", "Tag eins fünfhundert Kilometer."],
      ["Die Belegnummer ist 000 418 227.", "Die Belegnummer ist null null null, vier eins acht, zwei zwei sieben."],
      ["Die Bestellnummer ist 418 227 000.", "Die Bestellnummer ist vier eins acht, zwei zwei sieben, null null null."],
    ]);
    expectSpoken("en", [["About 100 000 people came.", "About 100,000 people came."]]);
  });

  it("does not make a thousand of a count and the size of what is counted", () => {
    expectSaid([
      ["Du brauchst 1 400 g Dose Tomaten.", "Du brauchst eins vierhundert Gramm Dose Tomaten."],
      ["Der Weg ist 1 500 m lang und kostet 1 500 € Miete.", "Der Weg ist fünfzehnhundert Meter lang und kostet fünfzehnhundert Euro Miete."],
    ]);
    expectUnchanged("en", ["Take exit 5 200 miles ahead."]);
    expectSpoken("en", [["Take exit 5 200 m ahead for 1 500 €.", "Take exit 5 200 meters ahead for 1,500 euros."]]);
  });

  it("does not put a year or a count into the amount before it", () => {
    expectSaid([
      ["Es waren 5 Mio. € 2025 und 6 Millionen € 2026.", "Es waren fünf Millionen Euro zweitausendfünfundzwanzig und sechs Millionen Euro zweitausendsechsundzwanzig."],
      ["Preise in € 2026.", "Preise in € zweitausendsechsundzwanzig."],
    ]);
  });

  it("keeps the sign of both ends of a span", () => {
    expectSaid([
      ["Es werden -5 bis -2 °C.", "Es werden minus fünf bis minus zwei Grad."],
      ["Heute -5 Grad, morgen −7 °C.", "Heute minus fünf Grad, morgen minus sieben Grad."],
      ["Heute -3/2 °C, morgen -3/-1 °C.", "Heute minus drei zwei Grad, morgen minus drei/minus ein Grad."],
    ]);
  });

  it("says days that share one month, and dates in brackets, in a list or with a short year", () => {
    expectSaid([
      ["Vom 12.-15.05.2026 ist zu.", "Vom zwölften bis fünfzehnten Mai zweitausendsechsundzwanzig ist zu."],
      ["Am 22. 12. 2026 ist zu.", "Am zweiundzwanzigsten Dezember zweitausendsechsundzwanzig ist zu."],
      ["Am 24. und 25.12. ist zu.", "Am vierundzwanzigsten und fünfundzwanzigsten Dezember ist zu."],
      ["Am 24./25.12. ist zu.", "Am vierundzwanzigsten und fünfundzwanzigsten Dezember ist zu."],
      ["Am 3., 4. und 5.12. ist Markt.", "Am dritten, vierten und fünften Dezember ist Markt."],
      ["Heute (22.12.) ist Markt.", "Heute (zweiundzwanzigster Dezember) ist Markt."],
      ["Termine: 15.1., 22.1. und 29.1.", "Termine, fünfzehnter Januar, zweiundzwanzigster Januar und neunundzwanzigster Januar."],
      ["Der nächste Termin: 15.1., danach 22.1.", "Der nächste Termin, fünfzehnter Januar, danach zweiundzwanzigster Januar."],
      ["Papier 16.12., Glas 17.12., Bio 18.12.", "Papier sechzehnter Dezember, Glas siebzehnter Dezember, Bio achtzehnter Dezember."],
      ["Urlaub 2.1. bis 5.1.", "Urlaub zweiter Januar bis fünfter Januar."],
      ["Gültig bis 31.12.27.", "Gültig bis einunddreißigsten Dezember siebenundzwanzig."],
      ["Vom 24.12.26 bis 2.1.27 ist zu.", "Vom vierundzwanzigsten Dezember sechsundzwanzig bis zweiten Januar siebenundzwanzig ist zu."],
      ["Urlaub 22.12. und 23.12.", "Urlaub zweiundzwanzigster Dezember und dreiundzwanzigster Dezember."],
      ["Geöffnet 24.12. 9-13 Uhr.", "Geöffnet vierundzwanzigster Dezember neun bis dreizehn Uhr."],
    ]);
  });

  it("does not take a version or a chapter for a date", () => {
    expectSaid([
      ["Ich empfehle Ubuntu 22.04. Das ist stabil.", "Ich empfehle Ubuntu zweiundzwanzig Punkt null vier. Das ist stabil."],
      ["Es läuft mit iOS 18.2. Das reicht.", "Es läuft mit iOS achtzehn Punkt zwei. Das reicht."],
      ["Nimm Node 22.12. npm ist dabei.", "Nimm Node zweiundzwanzig Punkt zwölf npm ist dabei."],
      ["Es läuft mit iOS 18.2. iPhones können es.", "Es läuft mit iOS achtzehn Punkt zwei iPhones können es."],
      ["Das steht in Kapitel 4.2. und 4.3.", "Das steht in Kapitel vier Punkt zwei und vier Punkt drei."],
      ["Das steht in Kapitel 3. und 4.2. noch einmal.", "Das steht in Kapitel drei und vier Punkt zwei noch einmal."],
      ["Das steht in Kapitel 2.3., nicht in 2.4.", "Das steht in Kapitel zwei Punkt drei, nicht in zwei Punkt vier."],
      ["Das ist neu (Version 4.2.) und gut.", "Das ist neu (Version vier Punkt zwei.) und gut."],
    ]);
  });

  it("knows Sunday inside a sentence and before opening hours, where \"so\" is written small", () => {
    expectSaid([
      ["Mo-So 8-20 Uhr.", "Montag bis Sonntag acht bis zwanzig Uhr."],
      ["Sa 9.30-16 Uhr, So 10-14 Uhr.", "Samstag neun Uhr dreißig bis sechzehn Uhr, Sonntag zehn bis vierzehn Uhr."],
      ["Sa und So 10-14 Uhr.", "Samstag und Sonntag zehn bis vierzehn Uhr."],
      ["Di: 9 bis 12 Uhr, Do: 14 Uhr.", "Dienstag, neun bis zwölf Uhr, Donnerstag, vierzehn Uhr."],
      ["Sa+So 10-14 Uhr.", "Samstag und Sonntag zehn bis vierzehn Uhr."],
      ["Sa 9-16 Uhr, So geschlossen.", "Samstag neun bis sechzehn Uhr, Sonntag geschlossen."],
      ["So 10-14 Uhr.", "Sonntag zehn bis vierzehn Uhr."],
      ["Mo. bis 18 Uhr, Fr. nur bis 16 Uhr.", "Montag bis achtzehn Uhr, Freitag nur bis sechzehn Uhr."],
      ["Abflug Fr 18:40, Rückflug So 20:15.", "Abflug Freitag achtzehn Uhr vierzig, Rückflug Sonntag zwanzig Uhr fünfzehn."],
      ["Sa, 10-14 Uhr. So, geschlossen.", "Samstag, zehn bis vierzehn Uhr. Sonntag, geschlossen."],
      ["Mo: 3/8 °C. So: 5 °C.", "Montag, drei acht Grad. Sonntag, fünf Grad."],
      ["So 9 Uhr wäre gut.", "So neun Uhr wäre gut."],
      ["Mira sagt: „So 9 Uhr wäre gut.“", "Mira sagt, „So neun Uhr wäre gut.“"],
      ["So, 10 Leute kommen.", "So, zehn Leute kommen."],
      ["Ab Mittwoch: Do 9 °C, So 5 °C.", "Ab Mittwoch, Donnerstag neun Grad, Sonntag fünf Grad."],
    ]);
  });

  it("does not make a Friday of a woman", () => {
    expectSaid([
      ["Fr. und Hr. Lindqvist kommen.", "Frau und Herr Lindqvist kommen."],
      ["Fr. von Moosgrund ruft an.", "Fr. von Moosgrund ruft an."],
      ["Fr. von 8 bis 11 Uhr und Fr. in der Halle.", "Freitag von acht bis elf Uhr und Freitag in der Halle."],
    ]);
  });

  it("reads a dash with spaces as a span where the numbers rise and nothing gives it another meaning", () => {
    expectSaid([
      ["Es kommen 3 – 5 Leute.", "Es kommen drei bis fünf Leute."],
      ["Von 2010 – 2020 war es ruhig.", "Von zweitausendzehn bis zweitausendzwanzig war es ruhig."],
      ["Tag 1 – 25 Leute.", "Tag eins – fünfundzwanzig Leute."],
      ["Heute 5 – 3 davon sind neu.", "Heute fünf – drei davon sind neu."],
      ["Wir essen um 8 – 10 Leute kommen.", "Wir essen um acht – zehn Leute kommen."],
      ["Das war 2019 – 2500 Leute kamen.", "Das war zweitausendneunzehn – zweitausendfünfhundert Leute kamen."],
      ["10 – 3 = 7 und 3 – 10 = -7", "zehn minus drei gleich sieben und drei minus zehn gleich minus sieben"],
    ]);
    expectSpoken("en", [
      ["It takes 5 - 10 people.", "It takes 5 to 10 people."],
      ["Option 5 - 10 people.", "Option 5 - 10 people."],
    ]);
  });

  it("says a slash after what is numbered, and one between two temperatures", () => {
    expectSaid([
      ["Seite 2/5 fehlt.", "Seite zwei von fünf fehlt."],
      ["Schritt 1/4: rühren.", "Schritt eins von vier, rühren."],
      ["Gleis 3/4 ist gesperrt.", "Gleis drei vier ist gesperrt."],
      ["Die Klassen 5/6, 7/8 und 9/10 fahren mit.", "Die Klassen fünf sechs, sieben acht und neun zehn fahren mit."],
      ["Die Klassen 1/2 und 3/4 fahren mit.", "Die Klassen eins zwei und drei vier fahren mit."],
      ["Die Form 2/3 hoch füllen.", "Die Form zwei Drittel hoch füllen."],
      ["Es fiel im Vergleich zum Vorjahr 1/3 weniger Regen.", "Es fiel im Vergleich zum Vorjahr ein Drittel weniger Regen."],
      ["Regal 3/8 links.", "Regal drei acht links."],
      ["Nimm 1/8 l Sahne und 3/4 TL Salz.", "Nimm ein Achtel Liter Sahne und drei Viertel Teelöffel Salz."],
      ["Es sind 14°/6° und 5 €/m².", "Es sind vierzehn Grad, sechs Grad und fünf Euro pro Quadratmeter."],
    ]);
  });

  it("says a length of time and an hour as what they are", () => {
    expectSaid([
      ["Er lief 2:01:39 Stunden.", "Er lief zwei Stunden eine Minute neununddreißig Sekunden."],
      ["Es dauert 1:30 h.", "Es dauert eine Stunde dreißig Minuten."],
      ["Um 19:30 h, offen 8–18:30.", "Um neunzehn Uhr dreißig, offen acht bis achtzehn Uhr dreißig."],
      ["Um 9:30 h, ab 8:00 h, von 9:00 h bis 17:00 h.", "Um neun Uhr dreißig, ab acht Uhr, von neun Uhr bis siebzehn Uhr."],
      ["Es wurde um 1:30 h länger.", "Es wurde um eine Stunde dreißig Minuten länger."],
      ["Sie lief 100 m 2 s schneller, das Video dauert 3 m 20 s.", "Sie lief einhundert Meter zwei Sekunden schneller, das Video dauert drei Minuten zwanzig Sekunden."],
    ]);
  });

  it("knows the units of the kitchen, of power, of data and of the weather, but no letter glued to a name", () => {
    expectSaid([
      ["2 EL Öl, 1 TL Salz und 1 Pck. Hefe.", "zwei Esslöffel Öl, ein Teelöffel Salz und 1 Päckchen Hefe."],
      ["Mit 230 V, 60 W und 5.000 mAh.", "Mit zweihundertdreißig Volt, sechzig Watt und fünftausend Milliamperestunden."],
      ["Es sind 100 MB/s, 10 s und 5 ms.", "Es sind einhundert Megabyte pro Sekunde, zehn Sekunden und fünf Millisekunden."],
      ["Bei 1.013 hPa fallen 5 l/m².", "Bei eintausenddreizehn Hektopascal fallen fünf Liter pro Quadratmeter."],
      ["Er braucht 6 l/100 km.", "Er braucht sechs Liter auf einhundert Kilometer."],
      ["Das Foto hat 10x15 cm und kostet 5,– €.", "Das Foto hat zehn mal fünfzehn Zentimeter und kostet fünf Euro."],
      ["Das iPhone 5s hat 4G.", "Das iPhone 5s hat 4G."],
    ]);
  });

  it("needs little time for a long word without a space", () => {
    for (const unit of ["a", "1.", "x9"]) {
      const start = performance.now();
      toSpokenForm(unit.repeat(2_000 / unit.length), "de");
      expect(performance.now() - start, unit).toBeLessThan(400);
    }
  });
});

describe("English", () => {
  it("writes out what is short", () => {
    expectSpoken("en", [
      ["The train leaves at 3 p.m. today, e.g. from platform 4.", "The train leaves at 3 PM today, for example from platform 4."],
      ["We meet at 3 p.m. Then we eat.", "We meet at 3 PM. Then we eat."],
      ["Dr. Lindqvist and Mr. Berg, i.e. two people.", "Doctor Lindqvist and Mr Berg, that is two people."],
      ["It is 5 km away, 22 °C, 12 %, 1 kg and 10-12 km.", "It is 5 kilometers away, 22 degrees Celsius, 12 percent, 1 kilogram and 10 to 12 kilometers."],
      ["Note: it costs €5; that is all.", "Note, it costs 5 euros, that is all."],
      ["On Dec. 22 it was No. 5 of many, etc. Then it ended.", "On December 22 it was Number 5 of many, et cetera. Then it ended."],
      ["Berg Inc. moved to Mt. Moos, see fig. 3.", "Berg Incorporated moved to Mount Moos, see figure 3."],
      ["This is by Berg Inc. Moosgrund wins.", "This is by Berg Incorporated. Moosgrund wins."],
      ["A letter by J. Berg.", "A letter by J Berg."],
      ["See p. 14 and pp. 20.", "See page 14 and pages 20."],
      ["It costs $12/month.", "It costs $12 per month."],
    ]);
  });

  it("reads spans, hours with minutes, and amounts of money whole", () => {
    expectSpoken("en", [
      ["Option 2 – 15%.", "Option 2 – 15 percent."],
      ["About 5 – 7 km.", "About 5 to 7 kilometers."],
      ["It is 5€-10€, up 5%-10%.", "It is 5 to 10 euros, up 5 to 10 percent."],
      ["The flight takes 2h 30m.", "The flight takes 2 hours 30 minutes."],
      ["Revenue rose to $5m last year.", "Revenue rose to $5 million last year."],
      ["The company raised £20m in May.", "The company raised £20 million in May."],
      ["The deal is worth €1.5 billion.", "The deal is worth 1.5 billion euros."],
      ["It costs €5-10, €5 – €10 or $5-10k.", "It costs 5 to 10 euros, 5 to 10 euros or $5 thousand to $10 thousand."],
      ["It is €50k, €1 more or €5/month.", "It is 50 thousand euros, 1 euro more or 5 euros per month."],
      ["Plan A costs €5 – 10 km away.", "Plan A costs 5 euros – 10 kilometers away."],
      ["It costs 500-1000 dollars for 100–1500 people.", "It costs 500 to 1000 dollars for 100 to 1500 people."],
      ["A phone costs 725-1350 euros.", "A phone costs 725 to 1350 euros."],
    ]);
  });

  it("leaves the rest", () => {
    expectUnchanged("en", [
      "It was 22. Then he left.",
      "No. I mean it.",
      "Version 2.3 runs at 192.0.2.1 for $19.99.",
      "Call 555-0123 at 15:30.",
      "The number is 500-1000, or 555-1000 at night.",
      "She is at 650-1234 or 555-1000 now.",
      "Try (212) 450-4000, 1 800 500-1000 or 212 750-1200.",
      "The hotline is 500-1000. Dial 350-1000. Our fax is 450-1000.",
      "Take vitamin C. Moosgrund is north.",
      "They live at 5 Elm Dr. Then turn left.",
      "No. 3 people replied, not 5.",
      "Pick A or B. Option B is cheaper.",
      "The answer is B. Option A is wrong.",
      "Take a €5-voucher or €10-5.",
    ]);
  });
});

describe("other languages and dates", () => {
  it("leaves a text in another language as it is", () => {
    expectUnchanged("pl", ["Spotkanie jest 22. grudnia: o 15:30, 5 km stąd."]);
    expectUnchanged("fr", ["C'est le 22. Nr. 5: 12 %."]);
  });

  it("tells a day from the number of a list item", () => {
    expect(["22. Dezember ist es", "3. Jan. 2026", "1. Mehl", "22.", "40. Mai", "3. Maibaum"].map(startsWithDate))
      .toEqual([true, true, false, false, false, false]);
  });
});
