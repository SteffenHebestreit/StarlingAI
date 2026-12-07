import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import type { ToolContext, ToolResult } from "../tools/registry.js";

/**
 * generate_docx WRITES WHAT IT WAS GIVEN, AND SAYS WHAT IT WROTE.
 *
 * Phase 4 lab, 2026-12-07: a .docx with "fünf nummerierte Regeln" and a table came out with the
 * rules unnumbered (every numbered paragraph pointed at the unresolved placeholder
 * `{starlingai-numbered-0}`) and, read back as text, a blank row above the table's header. The writer
 * could not read its own .docx, so it sent the file through three rounds of validation by other
 * agents (563 s), each of which rightly failed it. These tests read the package XML itself.
 */

/** One part of a .docx (a ZIP) as text, through the central directory. */
function zipPart(bytes: Buffer, name: string): string {
  const eocd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const entries = bytes.readUInt16LE(eocd + 10);
  let at = bytes.readUInt32LE(eocd + 16);
  for (let i = 0; i < entries; i++) {
    const method = bytes.readUInt16LE(at + 10);
    const compressed = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const localHeader = bytes.readUInt32LE(at + 42);
    if (bytes.toString("utf8", at + 46, at + 46 + nameLength) === name) {
      const dataStart = localHeader + 30 + bytes.readUInt16LE(localHeader + 26) + bytes.readUInt16LE(localHeader + 28);
      const data = bytes.subarray(dataStart, dataStart + compressed);
      return (method === 0 ? data : inflateRawSync(data)).toString("utf8");
    }
    at += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`${name} is not in the package`);
}

const paragraphs = (documentXml: string) => documentXml.match(/<w:p[ >].*?<\/w:p>/g) ?? [];
const textOf = (paragraphXml: string) => (paragraphXml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, "")).join("");
const numIdOf = (paragraphXml: string) => paragraphXml.match(/<w:numId w:val="([^"]*)"/)?.[1];

describe("generate_docx", () => {
  let workspace = "";

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "sai-generate-docx-"));
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  const generate = async (args: Record<string, unknown>): Promise<{ result: ToolResult; document: string; numbering: string }> => {
    await import("../tools/office-output.js");
    const { getTool } = await import("../tools/registry.js");
    const result = await getTool("generate_docx")!.execute({ output_file: "out.docx", ...args }, { sessionId: "docx-test", workspacePath: workspace } as ToolContext);
    const bytes = readFileSync(join(workspace, "out.docx"));
    return { result, document: zipPart(bytes, "word/document.xml"), numbering: zipPart(bytes, "word/numbering.xml") };
  };

  it("numbers a numbered list: its paragraphs point at a declared decimal numbering", async () => {
    const { document, numbering } = await generate({
      blocks: [
        { type: "heading", level: 1, text: "Sicherheitsunterweisung Werkstatt" },
        { type: "numbered", items: ["Schutzbrille tragen", "Gehörschutz tragen"] },
      ],
    });

    const listed = paragraphs(document).filter((p) => textOf(p) === "Schutzbrille tragen" || textOf(p) === "Gehörschutz tragen");
    expect(listed).toHaveLength(2);
    const numId = numIdOf(listed[0]!);
    expect(numId).toMatch(/^\d+$/);
    expect(numIdOf(listed[1]!)).toBe(numId);
    // The w:num with that id leads to an abstract numbering whose level 0 counts in decimals.
    const abstractId = numbering.match(new RegExp(`<w:num w:numId="${numId}"[^>]*>\\s*<w:abstractNumId w:val="(\\d+)"`))?.[1];
    expect(abstractId).toBeDefined();
    const abstract = numbering.match(new RegExp(`<w:abstractNum [^>]*w:abstractNumId="${abstractId}"[^>]*>(.*?)</w:abstractNum>`, "s"))?.[1] ?? "";
    expect(abstract).toContain('<w:numFmt w:val="decimal"/>');
    expect(abstract).toContain('<w:lvlText w:val="%1."/>');
  }, 30_000);

  it("numbers a numbered list written as Markdown, the same way", async () => {
    const { document } = await generate({ content: "# Regeln\n\n1. Schutzbrille tragen\n2. Gehörschutz tragen" });

    const listed = paragraphs(document).filter((p) => textOf(p).endsWith("tragen"));
    expect(listed.map(numIdOf)).toEqual([expect.stringMatching(/^\d+$/), expect.stringMatching(/^\d+$/)]);
  }, 30_000);

  it("starts a second numbered list at 1 again: each list is its own numbering", async () => {
    const { document, numbering } = await generate({
      blocks: [
        { type: "numbered", items: ["eins", "zwei"] },
        { type: "paragraph", text: "Zwischentext" },
        { type: "numbered", items: ["drei"] },
      ],
    });

    const byText = new Map(paragraphs(document).map((p) => [textOf(p), numIdOf(p)]));
    expect(byText.get("eins")).toBe(byText.get("zwei"));
    expect(byText.get("drei")).toMatch(/^\d+$/);
    expect(byText.get("drei")).not.toBe(byText.get("eins"));
    // A second w:num over the same abstract numbering would continue the count; this one restarts it.
    const second = numbering.match(new RegExp(`<w:num w:numId="${byText.get("drei")}"[^>]*>(.*?)</w:num>`, "s"))?.[1] ?? "";
    expect(second).toContain('<w:startOverride w:val="1"/>');
  }, 30_000);

  it("marks a table's first row as its header row, and only that row", async () => {
    const { document } = await generate({
      blocks: [{ type: "table", rows: [["Datum", "Thema", "Dauer"], ["06.10.2026", "Jahresunterweisung", "45 Minuten"]] }],
    });

    const rows = document.match(/<w:tr>.*?<\/w:tr>|<w:tr .*?<\/w:tr>/g) ?? [];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("<w:tblHeader/>");
    expect(rows[1]).not.toContain("<w:tblHeader");
  }, 30_000);

  it("gives every plain paragraph the Normal style it defines, so no paragraph is left without one", async () => {
    const bytes = await (async () => {
      await generate({
        blocks: [
          { type: "heading", level: 1, text: "Titel" },
          { type: "paragraph", text: "Fließtext" },
          { type: "numbered", items: ["eins"] },
          { type: "table", rows: [["Kopf"], ["Zelle"]] },
          { type: "page_break" },
        ],
      });
      return readFileSync(join(workspace, "out.docx"));
    })();
    const document = zipPart(bytes, "word/document.xml");
    const styles = zipPart(bytes, "word/styles.xml");

    expect(styles).toMatch(/<w:style w:type="paragraph" w:styleId="Normal"[^>]*>\s*<w:name w:val="Normal"\/>/);
    // Every paragraph names a style: Normal for text, table cells and the page break.
    const styleOf = (p: string) => p.match(/<w:pStyle w:val="([^"]+)"/)?.[1];
    expect(paragraphs(document).map((p) => [textOf(p), styleOf(p)])).toEqual([
      ["Titel", "Heading1"],
      ["Fließtext", "Normal"],
      ["eins", "ListParagraph"],
      ["Kopf", "Normal"],
      ["Zelle", "Normal"],
      ["", "Normal"],
    ]);
  }, 30_000);

  it("writes a Markdown pipe table in content as a table, not as a paragraph of pipes", async () => {
    // The lab run's content, verbatim in shape: content_writer wrote the table in Markdown.
    const { result, document } = await generate({
      content: "## Unterweisungsnachweis\n\n| Datum | Thema | Dauer |\n| --- | :---: | ---: |\n| 06.10.2026 | Jahresunterweisung | 45 Minuten |\n| 07.10.2026 | Nachschulung \\| Praxis |",
    });

    const rows = document.match(/<w:tr>.*?<\/w:tr>|<w:tr .*?<\/w:tr>/g) ?? [];
    expect(rows.map((row) => (row.match(/<w:tc>.*?<\/w:tc>/g) ?? []).map(textOf))).toEqual([
      ["Datum", "Thema", "Dauer"],
      ["06.10.2026", "Jahresunterweisung", "45 Minuten"],
      // An escaped pipe stays in its cell; a short row is filled to the header's width.
      ["07.10.2026", "Nachschulung | Praxis", ""],
    ]);
    expect(rows[0]).toContain("<w:tblHeader/>");
    expect(paragraphs(document).some((p) => textOf(p).includes("| Datum"))).toBe(false);
    expect(result.output).toContain('Contents: heading 2 "Unterweisungsnachweis"; table, 3 rows × 3 columns (first row is the header).');
  }, 30_000);

  // Discriminance controls: a pipe alone makes no table.
  it.each([
    ["no separator row follows", "Eingang | Ausgang\nbleibt Text", "Eingang | Ausgang bleibt Text"],
    ["the separator row has fewer cells than the header", "Eingang | Ausgang\n| --- |", "Eingang | Ausgang | --- |"],
    ["the separator row has no pipe", "| Kopf\n---", "| Kopf ---"],
  ])("keeps a line with a pipe as a paragraph when %s", async (_case, content, paragraph) => {
    const { result, document } = await generate({ content });

    expect(document).not.toMatch(/<w:tbl[ >]/);
    expect(paragraphs(document).map(textOf)).toContain(paragraph);
    expect(result.output).toContain("Contents: 1 paragraph.");
  }, 30_000);

  it("says what it wrote: the structure the writer cannot read back from a .docx", async () => {
    const { result } = await generate({
      title: "Sicherheitsunterweisung Werkstatt",
      blocks: [
        { type: "heading", level: 1, text: "Sicherheitsunterweisung Werkstatt" },
        { type: "numbered", items: ["a", "b", "c", "d", "e"] },
        { type: "paragraph", text: "Erster Absatz." },
        { type: "paragraph", text: "Zweiter Absatz." },
        { type: "table", rows: [["Datum", "Thema", "Dauer"], ["06.10.2026", "Jahresunterweisung", "45 Minuten"]] },
      ],
    });

    expect(result.success).toBe(true);
    expect(result.output).toMatch(/^DOCX saved to out\.docx \(\d+ bytes\)\. /);
    expect(result.output).toContain(
      'Contents: heading 1 "Sicherheitsunterweisung Werkstatt"; numbered list, 5 items; 2 paragraphs; table, 2 rows × 3 columns (first row is the header).',
    );
  }, 30_000);

  it("writes inline Markdown as formatting, not as asterisks", async () => {
    // Lab, 2026-12-07: a header row written `| **Datum** | **Thema** |` showed the asterisks in Word.
    const { document, result } = await generate({
      content: "# Die **Regeln**\n\nBitte **immer** die *Schutzbrille* tragen, siehe [Leitfaden](https://example.org/leitfaden) und `pruefen.sh`.\n\n"
        + "| **Datum** | **Thema** |\n| --- | --- |\n| 06.10.2026 | Jahresunterweisung |",
    });
    const runWith = (text: string) => [...document.matchAll(/<w:r>[\s\S]*?<\/w:r>/g)].map(([run]) => run).find((run) => run.includes(`>${text}</w:t>`)) ?? "";

    expect(document).not.toMatch(/<w:t[^>]*>[^<]*[*`[][^<]*<\/w:t>/);
    expect(runWith("immer")).toContain("<w:b/>");
    expect(runWith("Bitte ")).not.toContain("<w:b/>");
    expect(runWith("Schutzbrille")).toContain("<w:i/>");
    expect(runWith("pruefen.sh")).toContain('w:ascii="Consolas"');
    expect(document).toMatch(/<w:hyperlink\b[^>]*\br:id="[^"]+"[^>]*>[\s\S]*?>Leitfaden<\/w:t>/);
    expect(runWith("Datum")).toContain("<w:b/>");
    // The summary names the heading as a reader sees it.
    expect(result.output).toContain('Contents: heading 1 "Die Regeln"; 1 paragraph; table');

    const { officeDocumentText } = await import("../tools/office-document-text.js");
    expect(officeDocumentText(readFileSync(join(workspace, "out.docx")), ".docx")).toBe(
      "# Die Regeln\nBitte immer die Schutzbrille tragen, siehe Leitfaden und pruefen.sh.\n| Datum | Thema |\n| --- | --- |\n| 06.10.2026 | Jahresunterweisung |",
    );
  }, 30_000);

  it("names the title heading it adds, and the blocks that wrote nothing", async () => {
    const { result } = await generate({
      title: "Bericht",
      blocks: [
        { type: "paragraph", text: "Text." },
        { type: "table", rows: [] },
        { type: "list", items: ["x"] },
      ],
    });

    expect(result.output).toContain('Contents: heading 1 "Bericht"; 1 paragraph.');
    expect(result.output).toContain("Not written, empty or of an unknown type: table, list.");
  }, 30_000);
});
