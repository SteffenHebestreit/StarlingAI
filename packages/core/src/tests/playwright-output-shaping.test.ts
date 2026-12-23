/**
 * Playwright MCP 1.61 changed the shape of its answers: a "### Page" header over the URL and
 * title, "### Snapshot" with the yaml tree (or, after an action, a link to a file holding it) and
 * "### Ran Playwright code" with the code it ran. Shared findings strip the old "### Page state"
 * shape; the new one went through whole — a page's accessibility tree and Playwright code stored
 * as "facts" for every other specialist to read.
 *
 * Then the other way (harness lab 2026-12-14): the tree was dropped whole, and it is all of the
 * page's text, so every finding of a shop page read "- Console: 1 errors, 0 warnings". A finding
 * now holds the page's text, without the tree's markers, the page's chrome or the browser's notes.
 */
import { describe, expect, it } from "vitest";
import { extractKeyFacts, readableBrowserAnswer, readableSnapshotText } from "../tools/result-shaping.js";

const CLICK_ANSWER = [
  "### Ran Playwright code",
  "```js",
  "await page.getByRole('button', { name: 'Show prices' }).click();",
  "```",
  "### Page",
  "- Page URL: https://shop.example.com/pricing",
  "- Page Title: Pricing",
  "### Snapshot",
  "```yaml",
  "- generic [ref=e1]:",
  "  - heading \"Plans\" [level=1] [ref=e2]",
  "  - button \"Buy\" [ref=e9] [cursor=pointer]",
  "```",
  "Basic costs 9 EUR per month; Pro costs 29 EUR per month.",
].join("\n");

/** An invented tea shop's category page as browser_navigate answers it. */
const SHOP_TREE = [
  "- generic [active] [ref=e1]:",
  "  - banner [ref=e2]:",
  "    - link \"Kräuterkontor Moosgrund\" [ref=e3] [cursor=pointer]:",
  "      - /url: /index.html",
  "    - navigation [ref=e4]:",
  "      - link \"Start\" [ref=e5] [cursor=pointer]:",
  "        - /url: /",
  "  - complementary [ref=e6]:",
  "    - list [ref=e7]:",
  "      - listitem [ref=e8]:",
  "        - link \"Kräutertee\" [ref=e9] [cursor=pointer]:",
  "          - /url: /tee/kraeuter/",
  "  - main [ref=e10]:",
  "    - heading \"Tee\" [level=1] [ref=e11]",
  "    - paragraph [ref=e12]:",
  "      - strong [ref=e13]: \"8\"",
  "      - text: Sorten – Seite 1 von 2",
  "    - paragraph [ref=e30]: Alle Sorten stammen aus kontrolliertem Anbau im Moosgrund, werden frisch abgefüllt und kommen ohne Zusatz von Aromen aus; der Versand dauert zwei Werktage.",
  "    - list [ref=e14]:",
  "      - listitem [ref=e15]:",
  "        - 'img \"Bergminze ''Hochlage''\" [ref=e16]'",
  "        - heading \"Bergminze 'Hochlage'\" [level=3] [ref=e17]:",
  "          - link \"Bergminze 'Hochlage'\" [ref=e18] [cursor=pointer]:",
  "            - /url: /tee/bergminze.html",
  "        - paragraph [ref=e19]: 7,90 €",
  "        - paragraph [ref=e20]:",
  "          - generic [ref=e21]: ",
  "          - text: Auf Lager",
  "        - button \"In den Korb\" [ref=e22] [cursor=pointer]",
  "      - listitem [ref=e23]:",
  "        - heading \"Hagebutte\" [level=3] [ref=e24]:",
  "          - link \"Hagebutte\" [ref=e25] [cursor=pointer]:",
  "            - /url: /tee/hagebutte.html",
  "        - paragraph [ref=e26]: 5,40 €",
  "  - contentinfo [ref=e27]:",
  "    - text: Kräuterkontor Moosgrund ist erfunden",
].join("\n");

const NAVIGATE_ANSWER = (logName: string) => [
  "### Ran Playwright code",
  "```js",
  "await page.goto('https://tee.example/seite-1.html');",
  "```",
  "### Page",
  "- Page URL: https://tee.example/seite-1.html",
  "- Page Title: Tee – Kräuterkontor Moosgrund",
  "- Console: 1 errors, 0 warnings",
  "### Snapshot",
  "```yaml",
  SHOP_TREE,
  "```",
  "### Events",
  `- New console entries: .playwright-mcp/${logName}.log#L1`,
].join("\n");

describe("shared findings from Playwright MCP 1.61 answers", () => {
  it("keep the page's facts and its text, and drop the tree's markers, the code that ran and the headers", () => {
    const facts = extractKeyFacts(CLICK_ANSWER, "browser_click");
    expect(facts).toContain("Basic costs 9 EUR per month; Pro costs 29 EUR per month.");
    expect(facts).toContain("Plans\nBuy");
    for (const scaffolding of ["[ref=", "### Snapshot", "Ran Playwright code", "getByRole", "```", "### Page", "Page Title"]) {
      expect(facts, scaffolding).not.toContain(scaffolding);
    }
  });

  it("drop the link an action answers with in place of the tree", () => {
    const facts = extractKeyFacts(
      "### Page\n- Page URL: https://shop.example.com/\n### Snapshot\n- [Snapshot](.playwright-mcp/page-2026-09-25T19-55-09-899Z.yml)\nIn stock: 3 units.",
      "browser_navigate",
    );
    expect(facts).toBe("In stock: 3 units.");
  });

  it("hold the page's main text, prices included, and not the browser's console notes", () => {
    const facts = extractKeyFacts(NAVIGATE_ANSWER("console-2026-12-14T14-51-46-248Z"), "browser_navigate");
    expect(facts).toBe([
      "Tee", "8", "Sorten – Seite 1 von 2",
      "Alle Sorten stammen aus kontrolliertem Anbau im Moosgrund, werden frisch abgefüllt und kommen ohne Zusatz von Aromen aus; der Versand dauert zwei Werktage.",
      "Bergminze 'Hochlage'", "7,90 €", "Auf Lager", "In den Korb",
      "Hagebutte", "5,40 €",
    ].join("\n"));
  });

  it("read the same for two visits of one page", () => {
    expect(readableBrowserAnswer(NAVIGATE_ANSWER("console-2026-12-14T14-51-46-248Z")))
      .toBe(readableBrowserAnswer(NAVIGATE_ANSWER("console-2026-12-14T14-53-02-911Z")));
  });

  it("leave a fetched page's own text alone, its events list included", () => {
    const page = [
      "# Moosgrund im Winter",
      "",
      "### Events",
      "- 12. Dezember: Teeabend in der Alten Mühle",
      "- 19. Dezember: Kräuterwanderung am Moosbach",
      "",
      "- Console: 3 errors, 1 warnings",
    ].join("\n");
    expect(readableBrowserAnswer(page)).toBe(page);
    expect(extractKeyFacts(page, "web_fetch")).toContain("19. Dezember: Kräuterwanderung am Moosbach");
  });
});

describe("a snapshot's text", () => {
  it("leaves out the page's chrome landmarks", () => {
    const text = readableSnapshotText(SHOP_TREE);
    for (const chrome of ["Start", "Kräutertee", "ist erfunden"]) expect(text, chrome).not.toContain(chrome);
    expect(text).toContain("Hagebutte\n5,40 €");
  });

  it("keeps them when leaving them out leaves almost nothing", () => {
    const tree = [
      "- navigation [ref=e1]:",
      "  - list [ref=e2]:",
      ...Array.from({ length: 12 }, (_, i) => `    - listitem [ref=e${i + 3}]:\n      - link "Sorte Nummer ${i + 1} aus dem Moosgrund" [ref=e${i + 40}] [cursor=pointer]:\n        - /url: /tee/${i + 1}.html`),
    ].join("\n");
    const text = readableSnapshotText(tree);
    expect(text.split("\n")).toHaveLength(12);
    expect(text).toContain("Sorte Nummer 12 aus dem Moosgrund");
    expect(text).not.toContain("/url");
  });
});
