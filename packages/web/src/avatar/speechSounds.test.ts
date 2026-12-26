import { describe, expect, it } from "vitest";
import { saidText } from "./speechSounds";

/** The sounds of a text one after the other, without the lengths. */
const sounds = (text: string, language: string) => saidText(text, language)!.sounds.map(([sound]) => sound).join(" ");
/** Where in the text something new begins, and where of these it pauses. */
const places = (text: string, language = "de") => {
  const said = saidText(text, language)!;
  return {
    words: [...new Set(said.places.filter((_, index) => said.sounds[index]![0] !== "_"))],
    pauses: said.places.filter((_, index) => said.sounds[index]![0] === "_"),
  };
};

describe("saidText", () => {
  it("knows for every sound where its word begins, and pauses at the beginning, the end and the marks in between", () => {
    expect(places("Guten Morgen, du. Ja (heute)?")).toEqual({ words: [0, 6, 14, 18, 22], pauses: [-1, 12, 16, 21, 27] });
    expect(places("Erstens\nzweitens – drittens")).toEqual({ words: [0, 8, 19], pauses: [-1, 7, 17, 27] });
  });

  it("pauses longer after a sentence than at a comma, and once where two marks meet", () => {
    const said = saidText("Ja, ja. Ja!“ – Ja", "de")!;
    const pauses = said.sounds.filter(([sound]) => sound === "_").map(([, seconds]) => seconds);
    expect(pauses).toHaveLength(5);
    expect(pauses[2]).toBeGreaterThan(pauses[1]!);
    expect(pauses[3]).toBe(pauses[2]);
  });

  it("draws out the last syllable before a pause, from its vowel on", () => {
    const longer = (text: string, plain: string) => {
      const [before, after] = [text, plain].map((one) => saidText(one, "de")!.sounds.filter(([sound]) => sound !== "_"));
      return before!.map(([, seconds], index) => Math.round((seconds / after![index]![1]) * 10) / 10);
    };
    const [sounds] = [saidText("Monat", "de")!.sounds.map(([sound]) => sound).join(" ")];
    expect(sounds).toBe("_ M O T A T _");
    expect(longer("Monat, da", "Monat da").slice(0, 5)).toEqual([1, 1, 1, 1.5, 1.5]);
    expect(longer("Mai, da", "Mai da").slice(0, 3)).toEqual([1, 1.5, 1.5]);
  });

  it.each([
    ["Das ist z. B. so", [-1, 16]],
    ["Das ist z.B. so", [-1, 15]],
    ["Dr. Weber, Nr. 3", [-1, 9, 16]],
    ["Eine gut-gemeinte E-Mail an info@beispiel.de", [-1, 44]],
    ["Um 14:30 Uhr", [-1, 12]],
    ["Version 3.5.1", [-1, 13]],
  ])("does not pause inside %s", (text, pauses) => {
    expect(places(text).pauses).toEqual(pauses);
  });

  it.each([
    ["de", "Die KI hilft", "Die kah ih hilft"],
    ["de", "Ein PDF, bitte", "Ein peh deh eff, bitte"],
    ["de", "Die PIN der NATO", "Die pin der nato"],
    ["de", "HEUTE GEHT ES", "heute geht es"],
    ["de", "3,5 % von 20 €", "drei Komma fünf Prozent von zwanzig Euro"],
    ["de", "z. B. 5 kg bzw. 3 km", "zum Beispiel fünf Kilogramm beziehungsweise drei Kilometer"],
    ["de", "Dr. med. J. K. Weber", "Doktor med. jott kah Weber"],
    ["de", "Die KG", "Die kah geh"],
    ["en", "Mr. Lee vs. Dr. Kim", "mister Lee versus doctor Kim"],
    ["en", "In the U.S. of A", "In the you ess of A"],
    ["en", "The AI has a PDF", "The ay eye has a pee dee eff"],
    ["en", "I am 42 & well", "I am forty two and well"],
    ["en-US", "Good morning", "Good morning"],
  ])("says in %s: %s", (language, text, like) => {
    expect(sounds(text, language)).toBe(sounds(like, language.slice(0, 2)));
  });

  it("says \"thee\" before a vowel, and before a figure that begins with one", () => {
    const the = (text: string) => sounds(text, "en").split(" ").slice(1, 3).join(" ");
    for (const text of ["the end", "The hour", "the 8th", "the AI"]) expect(the(text), text).toBe("TH I");
    for (const text of ["the year", "The woman", "the 9th", "the", "the PDF"]) expect(the(text), text).toBe("TH UH");
    expect(sounds("Das the ist", "de")).toBe(sounds("Das te ist", "de"));
  });

  it("reads any other language letter by letter", () => {
    expect(sounds("Hola, amigo", "es")).toBe("_ H O L A _ A M I K O _");
    expect(sounds("Dzień dobry", "pl-PL")).toBe("_ T S I E T T O M R I _");
  });

  it("knows nothing of a text in other letters, and leaves out a word of them", () => {
    expect(saidText("Доброе утро", "ru")).toBeNull();
    expect(saidText("こんにちは", "ja")).toBeNull();
    // Without a space between them, some of these are one word with "AI" in it.
    expect(saidText("私はAIアシスタントです。", "ja")).toBeNull();
    expect(saidText("你好，我是AI助手。", "zh")).toBeNull();
    expect(sounds("Das ist мир egal", "de")).toBe(sounds("Das ist egal", "de"));
  });

  it.each(["de", "en", "es"])("reads whatever it is given in %s in a moment", (language) => {
    const rows = ["a", "A", "aB", "1", "1 ", "12 34-", "1.", "1-1", "$1", "19,99 Euro ", "am 3. ", "Teil IV ", "z.", "É̀", "'", ".\"", " ", "½", "PDFs "];
    for (const text of ["", " \n ", "…!?", "🙂🙂", "constructor __proto__", ...rows.flatMap((row) => [row.repeat(10_000), `${row.repeat(10_000)}:`])]) {
      const began = performance.now();
      const said = saidText(text, language);
      expect(performance.now() - began, text.slice(0, 10)).toBeLessThan(2_000);
      expect(said?.places).toHaveLength(said?.sounds.length ?? 0);
    }
  }, 60_000);
});
