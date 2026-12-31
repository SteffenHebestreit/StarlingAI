import { describe, expect, it } from "vitest";
import { extractHtmlLinks, formatLinkSection } from "../tools/page-links.js";
import { extractedFindingIsLowValue, extractKeyFacts, failedCallText, stripEditorialNotes } from "../tools/result-shaping.js";

describe("what the model reads of a call that failed (failedCallText)", () => {
  it.each([
    ["the error alone, where there is nothing else", { output: "", error: "File not found: a.md" }, "Error: File not found: a.md"],
    ["what the tool points at under the error", { output: "245.64000000000001 !== 245.64\n", error: "Test suite failed (exit 1). Output below." },
      "Error: Test suite failed (exit 1). Output below.\n245.64000000000001 !== 245.64"],
    ["what a tool without an error said", { output: "HTTP 404 Not Found" }, "HTTP 404 Not Found"],
    ["that nothing is known, where nothing was said", { output: " " }, "Error: unknown"],
    ["once what stands in both", { output: "worker run error: boom", error: "worker run error: boom" }, "Error: worker run error: boom"],
    ["once an error that opens the output", { output: "Pipeline: 1 of 2 steps.\n\n### b\nno such file", error: "Pipeline: 1 of 2 steps." }, "Error: Pipeline: 1 of 2 steps.\n\n### b\nno such file"],
    ["once what a command wrote to stderr", { output: "building\nld: symbol missing\nmake: *** [all] Error 1", error: "Exit code 2: Command failed: docker run sandbox sh -lc make\nld: symbol missing\nmake: *** [all] Error 1\n" },
      "Error: Exit code 2: Command failed: docker run sandbox sh -lc make\nbuilding\nld: symbol missing\nmake: *** [all] Error 1"],
    ["an error of several lines that the output does not repeat", { output: "started", error: "It ended early.\nLook at the port." }, "Error: It ended early.\nLook at the port.\nstarted"],
  ])("is %s", (_what, result, read) => {
    expect(failedCallText(result)).toBe(read);
  });
});

/**
 * Auto-share quality gate (May 2026). Shared facts kept filling up with raw
 * tool noise — %PDF bytes, bare HTTP-probe dumps, and login/nav boilerplate the
 * crawler dragged in — instead of the extracted "good stuff". The final
 * synthesis and the source-sensitive evidence backstop both read from shared
 * facts, so this noise actively degraded answers. extractedFindingIsLowValue
 * rejects those at the source while keeping substantive (even terse) findings.
 * Structural signals only — no topic keywords — so it generalizes across sites.
 */
describe("auto-share quality gate — extractedFindingIsLowValue", () => {
  it("rejects raw PDF / binary bytes", () => {
    expect(extractedFindingIsLowValue(
      "%PDF-1.7 %ï¿½ 204 0 obj <</Linearized 1/L 155767/O 207>> endobj xref 204 39 0000000016 00000 n 0000001522 00000 n",
    )).toBe(true);
    expect(extractedFindingIsLowValue(
      "stream x­ endstream endobj /FlateDecode /MediaBox [0 0 612 792]",
    )).toBe(true);
  });

  it("rejects bare HTTP-probe header dumps with no prose", () => {
    expect(extractedFindingIsLowValue(
      "200 OK final: https://example.com/doc.pdf?fileId=8ac7 content-type: application/pdf last-modified: Tue, 14 Jan 2025 19:20:13 GMT content-length: 155767",
    )).toBe(true);
  });

  it("rejects navigation / login / cookie boilerplate", () => {
    expect(extractedFindingIsLowValue(
      "Skip to main content Login Register Sign in My account Main menu Search the site Privacy policy "
      + "Cookie settings Newsletter subscribe Notifications Bookmarks Dashboard Logout Home",
    )).toBe(true);
  });

  it("rejects symbol / number-only blobs and empty input", () => {
    expect(extractedFindingIsLowValue("")).toBe(true);
    expect(extractedFindingIsLowValue("  \n  ")).toBe(true);
    expect(extractedFindingIsLowValue("123 456 789 | 0.0 :: -- >> << == 99% $4.20 #1")).toBe(true);
  });

  it("keeps a substantive prose finding", () => {
    expect(extractedFindingIsLowValue(
      "The Infineon IM73A135V01 is an analog differential MEMS microphone, not a digital PDM/I2S part. "
      + "It has 73 dB(A) SNR and 124 dB AOP, and requires an external ADC to interface with an ESP32-S3.",
    )).toBe(false);
  });

  it("keeps a terse spec-style finding (does not over-reject short substance)", () => {
    // A handful of real words is enough — only pure symbol/number dumps are dropped.
    expect(extractedFindingIsLowValue("SNR 73 dB(A), AOP 124 dB, analog differential output, IP57 rated."))
      .toBe(false);
  });

  it("keeps a search-results extract that contains real titles and snippets", () => {
    // extractKeyFacts output for a web_search result must survive the gate so the
    // useful breadth still reaches shared facts.
    const extracted = extractKeyFacts(
      "**Web Search Results for:** \"MEMS microphone datasheet\" (via searxng)\n"
      + "**XENSIV IM73A135 product brief — Infineon**\n"
      + "https://www.infineon.com/im73a135\n"
      + "High-performance analog MEMS microphone with 73 dB SNR for always-on voice applications.\n"
      + "**IM73A135V01 datasheet PDF**\n"
      + "https://datasheet4u.com/im73a135\n"
      + "Differential analog output, AOP 124 dB, IP57 dust and water resistant package.",
      "web_search",
    );
    expect(extractedFindingIsLowValue(extracted)).toBe(false);
  });
});

/**
 * web_fetch appends the fetched page's links after its text. That list is navigation for the
 * agent that fetched the page; auto-shared as a finding it would fill siblings' shared facts
 * with menus, the way the /url and bare-URL lines would if they were not stripped.
 */
describe("extractKeyFacts — web_fetch's links section", () => {
  it("keeps the page's facts and drops its link list", () => {
    const pageUrl = "http://93.184.215.14/";
    const links = extractHtmlLinks(
      "<a href=\"/dokumentation.html\">Dokumentation</a> <a href=\"/kontakt.html\">Kontakt</a> <a href=\"https://partner.example/\">Partner</a>",
      pageUrl,
    );
    const section = formatLinkSection(links, pageUrl, 1600).text;
    const output = `**Content from:** ${pageUrl}\n\n`
      + "Kurz\n\nGegründet 1987, 146 Mitarbeiter. Ein kurzer Absatz über das Unternehmen und sein Sortiment.\n\n"
      + `${section}\n\n`
      + "💡 If this content is useful for your task, call share_finding now to publish key facts for sibling agents before your iteration budget runs out.";

    const facts = extractKeyFacts(output, "web_fetch");
    expect(facts).toContain("1987");
    expect(facts).not.toContain("[Links on this page");
    for (const url of ["http://93.184.215.14/dokumentation.html", "http://93.184.215.14/kontakt.html", "https://partner.example/"]) {
      expect(facts).not.toContain(url);
    }
    expect(facts).toBe("Kurz\n\nGegründet 1987, 146 Mitarbeiter. Ein kurzer Absatz über das Unternehmen und sein Sortiment.");
  });
});

/**
 * stripEditorialNotes — remove the distiller's own "(Note: …)" commentary from a
 * shared finding. On a weak model these notes are often wrong/backwards (audit:
 * it stored "Manufacturer: Infineon (Note: … the component is manufactured by
 * STMicroelectronics)" — false; the part is Infineon). Findings are source facts
 * only; the strip is deterministic so it doesn't depend on the model obeying a
 * prompt rule.
 */
describe("stripEditorialNotes", () => {
  it("removes the exact backwards manufacturer note from the audit, leaving the correct fact", () => {
    const input =
      "* **Manufacturer**: Infineon Technologies AG (Note: Search results incorrectly attribute the IM73A135V01 to Infineon; the component is manufactured by STMicroelectronics)\n"
      + "* **Package Type**: LGA";
    const out = stripEditorialNotes(input);
    expect(out).toContain("Infineon Technologies AG");
    expect(out).toContain("LGA");
    expect(out).not.toMatch(/Note:/i);
    expect(out).not.toContain("STMicroelectronics");
  });

  it("strips bracketed and German note markers", () => {
    expect(stripEditorialNotes("Hersteller: Infineon [Hinweis: Quelle widerspricht sich]")).toBe("Hersteller: Infineon");
    expect(stripEditorialNotes("Value 5 V (Anmerkung: laut Modell)")).toBe("Value 5 V");
    expect(stripEditorialNotes("X (NB: editor guess)")).toBe("X");
  });

  it("strips a standalone note line but keeps the surrounding facts", () => {
    const out = stripEditorialNotes("* SNR: 73 dB(A)\nNote: I think the search was wrong\n* AOP: 124 dB");
    expect(out).toContain("SNR: 73 dB(A)");
    expect(out).toContain("AOP: 124 dB");
    expect(out).not.toMatch(/I think the search was wrong/);
  });

  it("does NOT touch real spec parentheticals (no over-reach)", () => {
    // These open with data, not a note marker, so they must survive verbatim.
    expect(stripEditorialNotes("SNR 73 dB(A), AOP 124 dB (typ.)")).toBe("SNR 73 dB(A), AOP 124 dB (typ.)");
    expect(stripEditorialNotes("Supply 2.3–3.0 V (operating range)")).toBe("Supply 2.3–3.0 V (operating range)");
    expect(stripEditorialNotes("Built 1709–1728 (Pöppelmann)")).toBe("Built 1709–1728 (Pöppelmann)");
  });

  it("is a no-op for empty / note-free text", () => {
    expect(stripEditorialNotes("")).toBe("");
    expect(stripEditorialNotes("Manufacturer: Infineon; SNR 73 dB(A)")).toBe("Manufacturer: Infineon; SNR 73 dB(A)");
  });
});
