import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import type { ToolContext } from "../tools/registry.js";

/**
 * THE WRITER OF A DOCUMENT CAN READ IT BACK.
 *
 * 2026-12-07, live: content_writer generated a correct .docx, then tried read_file on it to check,
 * and read_file refused the type. It generated the document again with overwrite: false, was
 * refused because the file existed, wrote a `_v2` copy, zipped both and added a README: three
 * generate_docx calls and about 75 s for a file that was right the first time. read_file now
 * reads a .docx or .pptx as its text, the way Word and PowerPoint lay it out, and the reading is
 * bounded, as the files are the user's and are read in the gateway.
 */
const workspace = mkdtempSync(join(tmpdir(), "sai-office-text-"));
afterAll(() => rmSync(workspace, { recursive: true, force: true }));
const ctx = { sessionId: "office-text", workspacePath: workspace } as ToolContext;

async function tool(name: string) {
  await import("../tools/filesystem.js");
  await import("../tools/office-output.js");
  const { getTool } = await import("../tools/registry.js");
  return getTool(name)!;
}

/** A ZIP container of the given entries, deflated unless `stored`. */
function zip(entries: Array<{ name: string; data: string | Buffer; stored?: boolean }>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const body = entry.stored ? raw : deflateRawSync(raw);
    const name = Buffer.from(entry.name, "utf8");
    const method = entry.stored ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(method, 10);
    record.writeUInt32LE(body.length, 20);
    record.writeUInt32LE(raw.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE(offset, 42);
    parts.push(local, name, body);
    central.push(record, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const W = "xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"";
const documentXml = (body: string) => `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`;
const paragraph = (text: string, properties = "") => `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}<w:r><w:t>${text}</w:t></w:r></w:p>`;

describe("read_file reads what generate_docx and generate_pptx wrote", () => {
  it("shows the writer its .docx as Word lays it out, so it need not write it again", async () => {
    const written = await (await tool("generate_docx")).execute({
      output_file: "Unterweisung.docx",
      content: "# Sicherheitsunterweisung Werkstatt\n\n1. Schutzbrille tragen.\n2. Gehörschutz ab 85 dB.\n\n| Datum | Thema |\n| --- | --- |\n| 06.10.2026 | Jahresunterweisung |",
    }, ctx);
    expect(written.success).toBe(true);

    // Where the tool says it wrote it: generated/ under a request, the workspace root here.
    const read = await (await tool("read_file")).execute({ path: String(written.metadata?.["outputPath"]) }, ctx);

    expect(read.error).toBeUndefined();
    expect(read.output).toBe([
      "# Sicherheitsunterweisung Werkstatt",
      "1. Schutzbrille tragen.",
      "2. Gehörschutz ab 85 dB.",
      "| Datum | Thema |",
      "| --- | --- |",
      "| 06.10.2026 | Jahresunterweisung |",
    ].join("\n"));
  }, 30_000);

  it("reads a .pptx slide by slide, and a window of it with offset/limit", async () => {
    const written = await (await tool("generate_pptx")).execute({
      output_file: "deck.pptx",
      slides: [{ layout: "title", title: "Kickoff", subtitle: "Werkstatt" }, { layout: "title-content", title: "Regeln", bullets: ["Schutzbrille"] }],
    }, ctx);
    expect(written.success).toBe(true);
    const read = await tool("read_file");

    const path = String(written.metadata?.["outputPath"]);

    expect((await read.execute({ path }, ctx)).output).toBe("## Slide 1\nKickoff\nWerkstatt\n## Slide 2\nRegeln\nSchutzbrille");
    expect((await read.execute({ path, offset: 4, limit: 2 }, ctx)).output).toBe("4\t## Slide 2\n5\tRegeln");
  }, 30_000);

  // An agent that was not shown the speaker notes wrote a deck anew without them, or over a secret in them.
  it("shows the speaker notes under the slide they belong to", async () => {
    const written = await (await tool("generate_pptx")).execute({
      output_file: "talk.pptx",
      slides: [{ layout: "title", title: "Kickoff" }, { title: "Regeln", bullets: ["Schutzbrille"], notes: "Erst fragen, wer \"Regel 1\" & 2 kennt.\nDann zeigen." }],
    }, ctx);
    expect(written.success).toBe(true);

    expect((await (await tool("read_file")).execute({ path: String(written.metadata?.["outputPath"]) }, ctx)).output)
      .toBe("## Slide 1\nKickoff\n## Slide 2\nRegeln\nSchutzbrille\nSpeaker notes:\nErst fragen, wer \"Regel 1\" & 2 kennt.\nDann zeigen.");
  }, 30_000);

  it("tells a writer refused an overwrite to keep the file it has, not to write a copy", async () => {
    const generate = await tool("generate_docx");
    const first = await generate.execute({ output_file: "Brief.docx", content: "Hallo" }, ctx);
    expect(first.success).toBe(true);

    const again = await generate.execute({ output_file: "Brief.docx", content: "Hallo", overwrite: false }, ctx);
    expect(again.success).toBe(false);
    expect(again.error).toContain(`Refusing to overwrite existing file: ${String(first.metadata?.["outputPath"])} (overwrite: false).`);
    expect(again.error).toContain("keep it and do not write it again; to replace it, call again with overwrite: true");
    // Without overwrite: false it replaces the file (control).
    expect((await generate.execute({ output_file: "Brief.docx", content: "Hallo" }, ctx)).success).toBe(true);
  }, 30_000);

  it("says what is wrong with a file that is not a document, and still refuses other binary types", async () => {
    mkdirSync(join(workspace, "uploads"), { recursive: true });
    writeFileSync(join(workspace, "uploads", "broken.docx"), "not a zip at all");
    writeFileSync(join(workspace, "uploads", "sheet.xlsx"), zip([{ name: "xl/workbook.xml", data: "<workbook/>" }]));
    const read = await tool("read_file");

    const broken = await read.execute({ path: "uploads/broken.docx" }, ctx);
    expect(broken.success).toBe(false);
    expect(broken.error).toBe("Could not read uploads/broken.docx as a .docx document: not a ZIP container (no end of central directory)");
    expect((await read.execute({ path: "uploads/sheet.xlsx" }, ctx)).error).toBe("File type .xlsx is not allowed for reading");
  });
});

describe("officeDocumentText: bounded for files the gateway reads", () => {
  const limits = { entryBytes: 4096, documentBytes: 10_000 };

  it("reads a hand-built document, the control for the bounds below", async () => {
    const { officeDocumentText } = await import("../tools/office-document-text.js");
    const bytes = zip([{ name: "word/document.xml", data: documentXml(paragraph("Regeln", "<w:pStyle w:val=\"Heading1\"/>") + paragraph("Kabel prüfen")) }]);

    expect(officeDocumentText(bytes, ".docx", limits)).toBe("# Regeln\nKabel prüfen");
  });

  it("numbers a list whose numbering part a script assembled with a <w:num> root", async () => {
    // A coder's hand-built .docx (Phase 4 lab, 2026-12-07): the part's root is <w:num>, not
    // <w:numbering>. Taken as a list instance, it would swallow the real one inside it.
    const { officeDocumentText } = await import("../tools/office-document-text.js");
    const numbering = `<w:num ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>`
      + `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:num>`;
    const item = (text: string) => paragraph(text, "<w:numPr><w:ilvl w:val=\"0\"/><w:numId w:val=\"1\"/></w:numPr>");
    const bytes = zip([{ name: "word/document.xml", data: documentXml(item("Schutzbrille") + item("Kabel")) }, { name: "word/numbering.xml", data: numbering }]);

    expect(officeDocumentText(bytes, ".docx", limits)).toBe("1. Schutzbrille\n2. Kabel");
  });

  it("finds the notes of a slide by its relations, as PowerPoint numbers them in the order they were made", async () => {
    const { officeDocumentText } = await import("../tools/office-document-text.js");
    const slide = (n: number, notes?: string) => [
      { name: `ppt/slides/slide${n}.xml`, data: `<p:sld><a:p><a:r><a:t>Folie ${n}</a:t></a:r></a:p></p:sld>` },
      { name: `ppt/slides/_rels/slide${n}.xml.rels`, data: "<Relationships><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>"
        + (notes ? `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="${notes}"/>` : "") + "</Relationships>" },
    ];
    const shape = (type: string, ...paragraphs: string[]) => `<p:sp><p:nvSpPr><p:nvPr><p:ph type="${type}"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody>${paragraphs.map((text) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`).join("")}</p:txBody></p:sp>`;
    const page = (n: number, ...notes: string[]) => ({ name: `ppt/notesSlides/notesSlide${n}.xml`, data: `<p:notes><p:cSld><p:spTree>${shape("sldImg")}${shape("body", ...notes)}${shape("sldNum", "7")}</p:spTree></p:cSld></p:notes>` });
    const deck = zip([...slide(1, "../notesSlides/notesSlide2.xml"), ...slide(2), ...slide(3, "/ppt/notesSlides/notesSlide1.xml"), ...slide(4, "../notesSlides/notesSlide3.xml"), page(1, "Zuerst gemacht.", "Zweiter Absatz."), page(2, "Danach gemacht."), page(3, "")]);

    expect(officeDocumentText(deck, ".pptx")).toBe([
      "## Slide 1", "Folie 1", "Speaker notes:", "Danach gemacht.",
      "## Slide 2", "Folie 2",
      "## Slide 3", "Folie 3", "Speaker notes:", "Zuerst gemacht.", "Zweiter Absatz.",
      "## Slide 4", "Folie 4",
    ].join("\n"));
  });

  it("stops an entry that inflates past its limit (a zip bomb)", async () => {
    const { officeDocumentText } = await import("../tools/office-document-text.js");
    const bomb = zip([{ name: "word/document.xml", data: documentXml(paragraph(" ".repeat(8192))) }]);

    expect(() => officeDocumentText(bomb, ".docx", limits)).toThrow("word/document.xml inflates past the 4096-byte read limit");
  });

  it("stops a document whose entries together inflate past its limit", async () => {
    const { officeDocumentText } = await import("../tools/office-document-text.js");
    const slide = (n: number) => ({ name: `ppt/slides/slide${n}.xml`, data: `<p:sld><a:p><a:r><a:t>${String(n).repeat(3000)}</a:t></a:r></a:p></p:sld>` });

    expect(officeDocumentText(zip([slide(1), slide(2), slide(3)]), ".pptx", limits)).toMatch(/^## Slide 1\n1{3000}\n## Slide 2\n/);
    expect(() => officeDocumentText(zip([slide(1), slide(2), slide(3), slide(4)]), ".pptx", limits)).toThrow(/inflates past (the|its) \d+-byte read limit/);
  });

  it("reads a document of unclosed tags in one pass, not one per tag", async () => {
    const { officeDocumentText } = await import("../tools/office-document-text.js");
    // 60 000 rows and list definitions that never close: a lazy match per opener reads to the end
    // each time, about 1.5e10 characters.
    const body = `<w:tbl>${"<w:tr>".repeat(60_000)}</w:tbl>${paragraph("Ende")}`;
    const numbering = `<w:numbering ${W}>${"<w:abstractNum w:abstractNumId=\"0\">".repeat(60_000)}</w:numbering>`;
    const bytes = zip([{ name: "word/document.xml", data: documentXml(body) }, { name: "word/numbering.xml", data: numbering }]);

    const started = Date.now();
    const text = officeDocumentText(bytes, ".docx");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(text).toBe("Ende");
  });

  it("reads a deck of very many slides in one pass, not one per slide", async () => {
    const { officeDocumentText } = await import("../tools/office-document-text.js");
    // Each slide asks for its own part and for its relations: a search through all entries for each compares
    // about 6e9 names.
    const slides = Array.from({ length: 65_000 }, (_, n) => ({ name: `ppt/slides/slide${n + 1}.xml`, data: "<p:sld><a:p><a:t>x</a:t></a:p></p:sld>", stored: true }));
    const deck = zip(slides);

    const started = Date.now();
    const text = officeDocumentText(deck, ".pptx");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(text).toMatch(/^## Slide 1\nx\n## Slide 2\nx\n[\s\S]*\n## Slide 65000\nx$/);
  });
});
