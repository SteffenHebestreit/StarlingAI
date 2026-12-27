import { expect, it } from "vitest";
import { saidWords } from "./saidWords";

/** The words said for a text, with a period for a long pause between them and a comma for a short one. */
const said = (text: string, language: "de" | "en" | null): string =>
  [...saidWords(text, language)].flatMap(({ words, pause }) => (pause ? [pause === "long" ? "." : ","] : words)).join(" ");

/** The lines of a table: a text, and behind the bar what is said for it. */
const lines = (table: string): [string, string][] => table.trim().split("\n").map((line) => line.trim().split(/\s+\|\s?/) as [string, string]);

it.each(lines(`
  Die KI liest HTML und PDF     | Die kah ih liest hah teh emm ell und peh deh eff
  KI                            | kah ih
  Die GmbH und npm              | Die geh emm beh hah und enn peh emm
  Alle PDFs und PCs             | Alle peh deh eff s und peh zeh s
  ChatGPT und OpenAI            | Chat geh peh teh und Open ah ih
  d.h. u. a. z. B. J. K. Weber  | das heißt unter anderem zum Beispiel jott kah Weber
  Vitamin C und x               | Vitamin zeh und ix
  Bauteil IM73                  | Bauteil ih emm dreiundsiebzig
  PCM1840, NW-1101 und NW-2106  | peh zeh emm achtzehn vierzig , enn weh elf null eins und enn weh zwei eins null sechs
  Stand-2026 oder Stand 1840    | Stand zweitausendsechsundzwanzig oder Stand achtzehnhundertvierzig
  Die NW-21065                  | Die enn weh einundzwanzigtausendfünfundsechzig
  ADAC, SAP und LED             | ah deh ah zeh , ess ah peh und ell eh deh
  Die PIN der NATO              | Die PIN der NATO
  DSGVO, ÖPNV und ADHS          | deh ess geh vau oh , Ö peh enn vau und ah deh hah ess
  Die AfD und die StVO          | Die ah eff deh und die ess teh vau oh
  Die SPÖ gewinnt               | Die ess peh Ö gewinnt
  Per LDAP zur XBOX             | Per ell DAP zur ix BOX
  Die UNO, ein UFO, UNESCO      | Die UNO , ein UFO , UNESCO
  Das ist IM Haus NEU           | Das ist IM Haus NEU
  HEUTE GEHT ES UM DIE API      | HEUTE GEHT ES UM DIE API
  USB, API, GPU                 | uh ess beh , ah peh ih , geh peh uh
  VGA. DVI. DP.                 | vau geh ah . deh vau ih . deh peh .
  HTML, HTTP, API               | hah teh emm ell , hah teh teh peh , ah peh ih
  KI UND IT: AB HEUTE NEU       | kah ih UND IT . AB HEUTE NEU
  IT, KI UND EDV                | ih teh , kah ih UND eh deh vau
  DIE EU UND DIE USA GEBEN NACH | DIE eh uh UND DIE uh ess ah GEBEN NACH
  DIE DSGVO GILT AB JETZT       | DIE deh ess geh vau oh GILT AB JETZT
  Hm, pst!                      | Hm , pst .
  Eine E-Mail zum T-Shirt       | Eine ih Mail zum tih Shirt
  Das E-Auto                    | Das eh Auto
  Kapitel IV                    | Kapitel vier
  Ludwig XIV und Teil IX        | Ludwig vierzehn und Teil neun
  Ludwig XV. war hier           | Ludwig fünfzehn war hier
  Johannes XXIII und Faktor X   | Johannes dreiundzwanzig und Faktor ix
  das VI                        | das vau ih
`))("spells in German what is no word, and nothing else: %s", (text, words) => {
  expect(said(text, "de")).toBe(words);
});

it.each(lines(`
  Dr. Weber, Nr. 3, Fr. Lang    | Doktor Weber , Nummer drei , Frau Lang
  am Fr. frei                   | am eff err frei
  5 kg bzw. ca. 3 Std.          | fünf Kilogramm beziehungsweise circa drei Stunden
  Tee usw. zum Preis inkl. MwSt | Tee und so weiter zum Preis inklusive Mehrwertsteuer
  OK, das WLAN der Hauptstr. 5  | okay , das weh lan der Hauptstraße fünf
  Gmail im Feb. auf iOS         | dschi mail im Februar auf ei oh ess
  Tel. 5, Tel: 6 und Tel 7      | Telefon fünf , Telefon . sechs und Telefon sieben
  Tel Aviv, Brot etc. kaufen    | Tel Aviv , Brot et zetera kaufen
  Setze min und max, 5 min      | Setze min und max , fünf Minuten
  2 EL Öl, ½ TL Salz und 1/4 TL | zwei Esslöffel Öl , ein halb Teelöffel Salz und ein Viertel Teelöffel
  TL;DR und einen TL Salz       | teh ell deh err und einen teh ell Salz
`))("says a German short form in full, and hears no end of a sentence in it: %s", (text, words) => {
  expect(said(text, "de")).toBe(words);
});

it.each(lines(`
  19,99 € im Monat              | neunzehn Euro und neunundneunzig Cent im Monat
  19,99 Euro und 3,50 EUR       | neunzehn Euro und neunundneunzig Cent und drei Euro und fünfzig Cent
  5 EUR und 5 Euro              | fünf Euro und fünf Euro
  0,99 € mehr                   | neunundneunzig Cent mehr
  1.250,00 €                    | eintausendzweihundertfünfzig Euro
  1999 € oder $1299,50          | eintausendneunhundertneunundneunzig Euro oder eintausendzweihundertneunundneunzig Dollar und fünfzig Cent
  £2.50 und 2,50 £              | zwei Pfund und fünfzig pence und zwei Pfund und fünfzig pence
  3,5 Mio. € und $75 Millionen  | drei Komma fünf Millionen Euro und fünfundsiebzig Millionen Dollar
  3,5 % & 20 °C                 | drei Komma fünf Prozent und zwanzig Grad Celsius
  100 km/h auf 50 m²            | einhundert Kilometer pro Stunde auf fünfzig Quadratmeter
  2 km², 3 cm² und 4 mm²        | zwei Quadratkilometer , drei Quadratzentimeter und vier Quadratmillimeter
  5 m³, 6 km³, 7 cm³ und 8 mm³  | fünf Kubikmeter , sechs Kubikkilometer , sieben Kubikzentimeter und acht Kubikmillimeter
  bei 20 °Celsius               | bei zwanzig Grad Celsius
  2 × 3 + 1 = 7                 | zwei mal drei plus eins gleich sieben
  ½ Liter, 2 ½ Tassen, 3/4 voll | ein halb Liter , zwei ein halb Tassen , drei Viertel voll
  am 13/4 und 1/45              | am dreizehn vier und eins fünfundvierzig
`))("says German amounts and signs: %s", (text, words) => {
  expect(said(text, "de")).toBe(words);
});

it.each(lines(`
  am 24.12.2026                 | am vierundzwanzigsten zwölften zweitausendsechsundzwanzig
  bis 31.12. offen              | bis einunddreißigsten zwölften offen
  Am 3. Tag und 1. Mai          | Am dritten Tag und ersten Mai
  vom 3.–5. Juni                | vom dritten bis fünften Juni
  Zimmer 12. Bitte klopfen      | Zimmer zwölf . Bitte klopfen
  Industrie 4.0. Version 0.5.   | Industrie vier Punkt null . Version null Punkt fünf .
  Um 14:30 Uhr oder 9.15 Uhr    | Um vierzehn Uhr dreißig oder neun Uhr fünfzehn
  9:00–10:15 Uhr                | neun Uhr bis zehn Uhr fünfzehn
  5-10 oder 5 – 10 Minuten      | fünf bis zehn oder fünf bis zehn Minuten
  2020-2026                     | zweitausendzwanzig bis zweitausendsechsundzwanzig
  500-1000 und 3000–5000 Euro   | fünfhundert bis eintausend und dreitausend bis fünftausend Euro
  10000-15000 Schritte          | zehntausend bis fünfzehntausend Schritte
  31:28, 3:1 und 1:50.000       | einunddreißig , achtundzwanzig , drei , eins und eins , fünfzigtausend
  7:12345678 oder 9:5           | sieben , eins zwei drei vier fünf sechs sieben acht oder neun , fünf
  2026-12-26                    | zweitausendsechsundzwanzig zwölf sechsundzwanzig
  -5 Grad (−3)                  | minus fünf Grad , minus drei ,
  der 5-jährige                 | der fünf jährige
`))("says German days, times and ranges: %s", (text, words) => {
  expect(said(text, "de")).toBe(words);
});

it.each(lines(`
  I am here at 9 am.            | eye am here at nine ay em .
  10:30 a.m. or 6 PM            | ten thirty ay em or six pee em
  Option A, a Q&A on A4 paper   | Option ay , a cue and ay on ay four paper
  A book and A's                | A book and A's
  The MIT has FAQs on an SUV    | The em eye tee has eff ay cue s on an ess you vee
  DO NOT ask NASA               | DO NOT ask NASA
  ADHD, IoT and the OECD        | ay dee aitch dee , eye oh tee and the oh ee see dee
  AI IS NOW HERE, IN THE USA    | ay eye IS NOW HERE , IN THE you ess ay
  NEW: THE UK AND THE EU        | NEW . THE you kay AND THE ee you
  Send the JPEG and the UUID    | Send the jay PEG and the you you eye dee
  An IEEE norm                  | An eye ee ee ee norm
  World War II, Henry VIII      | World War two , Henry eight
  World War II ended in 1945, and much of Europe was rebuilt. | World War two ended in nineteen forty five , and much of Europe was rebuilt .
  My plan: try it by Friday     | My plan . try it by Friday
  I don’t think it’s ready      | eye don’t think it’s ready
  UA1234 and AB-1234            | you ay twelve thirty four and ay bee one thousand two hundred thirty four
  Hmm, shh                      | Hmm , shh
`))("spells in English what is no word, and nothing else: %s", (text, words) => {
  expect(said(text, "en")).toBe(words);
});

it.each([
  ["de", "SELBST HERBST ERNST JETZT NICHT RECHTS LINKS HÜBSCH JAGD NERV ZWEI SCHNEE STRENG PSYCHE CHAOS KNIE TSCHÜSS GEHT STUHL"],
  ["en", "FIRST LENGTH WORLD MISC SIGNS TASKS NIGHT WATCH WRITE SPRING SHRIMP THREE GHOST CRISP SQUARE SCHOOL RHYME KNOWN BOTTLE STRENGTHS"],
] as const)("takes no word for an abbreviation that somebody stresses in %s with capitals", (language, words) => {
  expect(words.split(" ").map((word) => said(`so ${word}`, language))).toEqual(words.split(" ").map((word) => `so ${word}`));
});

it.each(lines(`
  Mr. Lee vs. Dr. Kim, Jr.      | mister Lee versus doctor Kim , junior
  No. 5 and #6                  | number five and number six
  No. He left.                  | No . He left .
  St. Mary, 5 Main St. in York  | saint Mary , five Main street in York
  St Mary, 5 Main St, York      | saint Mary , five Main street , York
  Jan 5, Mar 6 and Dec. 7       | January five , March six and December seven
  Jan likes the Sun             | Jan likes the Sun
  Jan-Erik in the Sun-Times     | Jan Erik in the Sun Times
  Sat 3 May or Sun, 4 May       | Saturday three May or Sunday , four May
  Jan 2026, Sat 10:30           | January twenty twenty six , Saturday ten thirty
  The Sun, 93 million miles     | The Sun , ninety three million miles
  The Sun 4.6 billion years ago | The Sun four point six billion years ago
  5 g, 2 lbs and 6 ft           | five grams , two pounds and six feet
  Here are 5 great ideas        | Here are five great ideas
  30 min at 60 mph              | thirty minutes at sixty miles per hour
  Just a sec, the min is 5 sec  | Just a sec , the min is five seconds
  2 hrs, 1 hr and 250ms         | two hours , one hour and two hundred fifty milliseconds
  Gmail, Ctrl+C                 | gee mail , control plus see
`))("says an English short form in full, but not a word that looks like it: %s", (text, words) => {
  expect(said(text, "en")).toBe(words);
});

it.each(lines(`
  It costs $19.99 today         | It costs nineteen dollars and ninety nine cents today
  Only $0.99 or £1.50           | Only ninety nine cents or one pounds and fifty pence
  $1,250.00                     | one thousand two hundred fifty dollars
  $ 5, $1299 or $500-$1000      | five dollars , one thousand two hundred ninety nine dollars or five hundred dollars to one thousand dollars
  $10k, $2.25M and €3bn         | ten thousand dollars , two point two five million dollars and three billion euros
  $75 million more              | seventy five million dollars more
  5€, 5 EUR and 7 USD           | five euros , five euros and seven you ess dollars
  At 9:00 or 9:00 am            | At nine o'clock or nine ay em
  9:00-10:15, 14:00             | nine to ten fifteen , fourteen
  the 1st, 12th and 23rd        | the first , twelve th and twenty third
  the 1990s                     | the nineteen ninety s
  5-10 minutes, 5–10 miles      | five to ten minutes , five ten miles
  2020-2026                     | twenty twenty to twenty twenty six
  8000-10000, 10000-15000       | eight thousand to ten thousand , ten thousand to fifteen thousand
  16:9 or 1:1000                | sixteen to nine or one to one thousand
  2026-12-26                    | twenty twenty six twelve twenty six
  1/2 cup at 42 °F              | one half cup at forty two degrees Fahrenheit
  2 1/2 cups or 1½              | two and a half cups or one and a half
  3/4 cup, 2 1/4 or 1 3/4 miles | three quarters cup , two and a quarter or one and three quarters miles
  1 m², 2 km², 3 cm² and 4 mm²  | one square meters , two square kilometers , three square centimeters and four square millimeters
  5 m³, 6 km³, 7 cm³ and 8 mm³  | five cubic meters , six cubic kilometers , seven cubic centimeters and eight cubic millimeters
`))("says English amounts, times and ranges: %s", (text, words) => {
  expect(said(text, "en")).toBe(words);
});

it.each([
  ["de", "0800 1234567", "null acht null null , eins zwei drei vier fünf sechs sieben"],
  ["de", "0171/2345678 an", "null eins sieben eins , zwei drei vier fünf sechs sieben acht an"],
  ["de", "(030) 12345-67", ", null drei null , eins zwei drei vier fünf , sechs sieben"],
  ["de", "0461 - 98765", "null vier sechs eins , neun acht sieben sechs fünf"],
  ["en", "1-800-555-0199", "one , eight zero zero , five five five , zero one nine nine"],
  ["en", "555-0123", "five five five , zero one two three"],
  // Days and hours, and a few numbers in a row.
  ["en", "12/24/2026", "twelve twenty four twenty twenty six"],
  ["en", "2026-12-26 14:30", "twenty twenty six twelve twenty six fourteen thirty"],
  ["en", "839 201", "eight hundred thirty nine two hundred one"],
] as const)("says in %s the number of a phone digit by digit, but no other: %s", (language, text, words) => {
  expect(said(text, language)).toBe(words);
});

it.each([
  ["de", "info@beispiel.de", "info ät beispiel Punkt de"],
  ["de", "www.beispiel.example", "weh weh weh Punkt beispiel example"],
  ["de", "bericht.txt", "bericht teh ix teh"],
  ["en", "j.lee@example.com", "jay dot lee at example dot com"],
  ["en", "the index.html", "the index dot aitch tee em ell"],
  ["en", "the end.Now", "the end Now"],
] as const)("says in %s the marks in the name of a page: %s", (language, text, words) => {
  expect(said(text, language)).toBe(words);
});

it.each([
  ["Ja: so; und… (gut), nein!", "Ja . so . und . , gut , , nein ."],
  ["„Ja.“ Nein – oder — doch?", "Ja . Nein , oder , doch ."],
  ["Erstens\nzweitens", "Erstens . zweitens"],
  ["gut-gemeint. und so", "gut gemeint und so"],
])("pauses at the marks between words: %s", (text, words) => {
  expect(said(text, "de")).toBe(words);
});

it.each(["de", "en", null] as const)("has words in %s for every sign", (language) => {
  for (const sign of "km/h m² km² cm² mm² m³ km³ cm³ mm³ % € $ £ & + = @ × ÷ ½ ⅓ ⅔ ¼ ¾ 1/2 1/3 1/4 2/3 3/4 ° °C °F".split(" ")) {
    const [first, ...words] = said(`so ${sign}`, language).split(" ");
    expect([first, words.length > 0], sign).toEqual(["so", true]);
    expect(words, sign).not.toContain("undefined");
  }
});

it("takes an accent that is a sign of its own for a part of the word", () => {
  expect(said("Scho\u0308ne Gru\u0308ße", "de")).toBe("Scho\u0308ne Gru\u0308ße");
});

it("says figures and signs in English where it does not know the language, and leaves the words alone", () => {
  expect(said("Hola, 5 € y PDF del Dr. Sí.", null)).toBe("Hola , five euros y PDF del Dr Sí .");
  expect(said("EE.UU. y U.S. 9:00 am 5-10", null)).toBe("EE UU y US nine am five to ten");
  expect(said("555-0123 o 16:9", null)).toBe("five five five , zero one two three o sixteen , nine");
});

it("tells where in the text every piece begins, and every row of a phone number", () => {
  const places = (text: string) => [...saidWords(text, "de")].map(({ place }) => place);
  expect(places("Am 3. Mai, 5 € z. B. an 030 1234567.")).toEqual([0, 3, 6, 9, 11, 15, 21, 24, 28, 28, 35]);
  expect(places("Im 16:9")).toEqual([0, 3, 5, 6]);
});
