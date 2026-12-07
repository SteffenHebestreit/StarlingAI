import { describe, expect, it } from "vitest";
import { inlineMarkdownPlain, inlineMarkdownRuns } from "../tools/markdown-inline.js";

/**
 * INLINE MARKDOWN BECOMES FORMATTING, AND TEXT THAT ONLY LOOKS LIKE IT STAYS TEXT.
 *
 * generate_docx wrote `**Datum**` into a Word table as the asterisks themselves (lab, 2026-12-07).
 * The runs here carry the formatting instead; the cases below that must stay literal are the
 * controls, since a reader that formats too eagerly mangles arithmetic and file names.
 */
describe("inlineMarkdownRuns", () => {
  it.each([
    ["**Datum**", [{ text: "Datum", bold: true }]],
    ["__Datum__", [{ text: "Datum", bold: true }]],
    ["Bitte **immer** tragen", [{ text: "Bitte " }, { text: "immer", bold: true }, { text: " tragen" }]],
    ["die *Schutzbrille*", [{ text: "die " }, { text: "Schutzbrille", italics: true }]],
    ["die _Schutzbrille_", [{ text: "die " }, { text: "Schutzbrille", italics: true }]],
    ["***beides***", [{ text: "beides", bold: true, italics: true }]],
    ["**fett *und kursiv* hier**", [{ text: "fett ", bold: true }, { text: "und kursiv", bold: true, italics: true }, { text: " hier", bold: true }]],
    ["*kursiv **fett** mehr*", [{ text: "kursiv ", italics: true }, { text: "fett", bold: true, italics: true }, { text: " mehr", italics: true }]],
    ["`npm test` ausführen", [{ text: "npm test", code: true }, { text: " ausführen" }]],
    ["siehe [Leitfaden](https://example.org/a)", [{ text: "siehe " }, { text: "Leitfaden", link: "https://example.org/a" }]],
    ["[**Wichtig**](mailto:team@example.org)", [{ text: "Wichtig", bold: true, link: "mailto:team@example.org" }]],
  ] as const)("reads %j as formatting", (text, runs) => {
    expect(inlineMarkdownRuns(text)).toEqual(runs);
  });

  it.each([
    "2 * 3 * 4 = 24",
    "snake_case_name und my__file",
    "Datei_v2_",
    "_Datei_name",
    "Summe * 2*",
    "*Hinweis *",
    "Pflichtfeld*",
    "**nicht geschlossen",
    "* kein Kursiv *",
    "[kein Link](javascript:alert(1))",
    "[kein Link] (https://example.org)",
  ])("leaves %j as it is", (text) => {
    expect(inlineMarkdownRuns(text)).toEqual([{ text }]);
  });

  it("takes an escaped marker for the marker itself", () => {
    expect(inlineMarkdownRuns("\\*kein Fett\\* und 5\\_000")).toEqual([{ text: "*kein Fett* und 5_000" }]);
  });

  it("gives the text a reader sees, for summaries and headings", () => {
    expect(inlineMarkdownPlain("**Regeln** für die *Werkstatt* ([Leitfaden](https://example.org))")).toBe("Regeln für die Werkstatt (Leitfaden)");
    expect(inlineMarkdownRuns("")).toEqual([]);
  });
});
