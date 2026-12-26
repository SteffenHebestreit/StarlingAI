/**
 * Office artifact emitters — Wave C.
 *
 * generate_docx — emit a Word .docx from a Markdown-like body or a structured
 *                 paragraph/heading/list/table list. Uses the `docx` package.
 * generate_pptx — emit a PowerPoint .pptx from a structured slide list. Uses
 *                 the `pptxgenjs` package.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { dirname, extname } from "node:path";
import {
  AlignmentType,
  Document as DocxDocument,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  ExternalHyperlink,
  type ParagraphChild,
} from "docx";
import { inlineMarkdownPlain, inlineMarkdownRuns } from "./markdown-inline.js";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// pptxgenjs ships UMD-style typings (`export as namespace`) which trip
// TS NodeNext default-import detection. Load it through createRequire so
// we get the runtime constructor without the type-system surprise.
const PptxGenJS = require("pptxgenjs") as new () => {
  title?: string;
  author?: string;
  addSlide(): {
    background?: { color: string };
    addText(text: string | Array<{ text: string; options?: Record<string, unknown> }>, options?: Record<string, unknown>): void;
    addImage(opts: { data: string; x: number; y: number; w: number; h: number }): void;
    addNotes(notes: string): void;
  };
  write(opts: { outputType: string }): Promise<unknown>;
};
import { childLogger } from "../logger.js";
import { registerTool, type ToolContext, type ToolResult } from "./registry.js";
import { overwriteGuard, resolvePathWithinWorkspace } from "./workspace-path.js";
import { markWrittenNote, refuseMarkOverSecret } from "./redaction-mark.js";
import { PRODUCT } from "../product/index.js";

const log = childLogger("tool:office-output");

function fail(message: string): ToolResult {
  return { success: false, output: "", error: message };
}

function slugify(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "document";
}

async function resolveOutputFile(
  args: Record<string, unknown>,
  ctx: ToolContext,
  expectedExt: string,
  fallbackTitle: string,
): Promise<{ ok: true; resolved: string; relativePath: string } | { ok: false; error: string }> {
  const requestedRaw = typeof args["output_file"] === "string" ? String(args["output_file"]).trim() : "";
  const titleRaw = typeof args["title"] === "string" ? String(args["title"]).trim() : "";
  const requested = requestedRaw || `${slugify(titleRaw || fallbackTitle)}${expectedExt}`;
  if (extname(requested).toLowerCase() !== expectedExt) {
    return { ok: false, error: `output_file must use the ${expectedExt} extension` };
  }
  try {
    const r = resolvePathWithinWorkspace(requested, ctx.workspacePath);
    return { ok: true, resolved: r.resolved, relativePath: r.relativePath };
  } catch {
    return { ok: false, error: "output_file must resolve inside the workspace" };
  }
}


// ─────────────────────────────────────────────────────────────────────────────
// generate_docx
// ─────────────────────────────────────────────────────────────────────────────

interface DocxBlock {
  type: "heading" | "paragraph" | "bullets" | "numbered" | "table" | "image" | "page_break";
  level?: 1 | 2 | 3 | 4 | 5 | 6;
  text?: string;
  items?: string[];
  rows?: string[][];
  imagePathBase64?: string;
  imageWidthPt?: number;
  imageHeightPt?: number;
  imageMime?: string;
  alignment?: "left" | "center" | "right";
}

/**
 * The numbering every "numbered" block points at. A paragraph's numbering reference resolves only
 * against a definition the document declares: without one, docx wrote the placeholder
 * `{starlingai-numbered-0}` where Word expects a number, and the list came out without numbers.
 */
const NUMBERED_LIST_REFERENCE = "starlingai-numbered";
const DOCX_NUMBERING = {
  config: [{
    reference: NUMBERED_LIST_REFERENCE,
    levels: [{
      level: 0,
      format: LevelFormat.DECIMAL,
      text: "%1.",
      alignment: AlignmentType.START,
      style: { paragraph: { indent: { left: 720, hanging: 360 } } },
    }],
  }],
};

/**
 * The body text style. The docx package's styles base every heading on "Normal" but define no
 * "Normal", so a plain paragraph had no style at all: python-docx reads its style as None, and a
 * check script's `paragraph.style.name` threw. Defined here and named on every plain paragraph
 * (the package cannot mark a style as the default).
 */
const NORMAL_STYLE_ID = "Normal";
const DOCX_STYLES = { paragraphStyles: [{ id: NORMAL_STYLE_ID, name: "Normal", quickFormat: true }] };

registerTool({
  name: "generate_docx",
  description:
    "Generate and save a Microsoft Word .docx in the workspace. Accepts either Markdown-like text via 'content' (auto-converted) or a structured 'blocks' array of {type: 'heading'|'paragraph'|'bullets'|'numbered'|'table'|'image'|'page_break'} entries for richer layout. Best for business letters, formal reports, contract drafts, and any deliverable where the recipient expects to open in Word.",
  embeddingDescription:
    "docx word document generate write business letter report office microsoft formal deliverable Word-Dokument erstellen",
  parameters: {
    type: "object",
    properties: {
      title: {
        type: "string",
        description: "Optional document title (rendered as Heading 1 at the top when no explicit heading block exists).",
      },
      content: {
        type: "string",
        description: "Markdown-like body. Used when 'blocks' is not provided. Headings (#..######), paragraphs (blank-line-separated), bullets (-/*), numbered lists (1.) and pipe tables (a header row, then a | --- | row) are recognized, and in their text **bold**, *italic*, `code` and [links](https://…). For images or page breaks pass 'blocks' instead.",
      },
      blocks: {
        type: "array",
        description: "Structured block list. Each: {type, ...}. Supported types: heading (level, text, alignment), paragraph (text, alignment), bullets (items[]), numbered (items[]), table (rows[][], the first row is the header row), image (imagePathBase64, imageMime, imageWidthPt, imageHeightPt), page_break. Text may use **bold**, *italic*, `code` and [links](https://…).",
        items: { type: "object" },
      },
      author: {
        type: "string",
        description: "Optional author name embedded in document properties.",
      },
      output_file: {
        type: "string",
        description: "Workspace-relative output path (must end in .docx). Defaults to a slug of the title.",
      },
      overwrite: {
        type: "boolean",
        description: "When false, fail instead of overwriting an existing file. Default true.",
      },
    },
    required: [],
  },
  async execute(args, ctx) {
    const title = typeof args["title"] === "string" ? String(args["title"]).trim() : "";
    const author = typeof args["author"] === "string" ? String(args["author"]).trim() : "";
    const overwrite = args["overwrite"] !== false;
    const blocks = Array.isArray(args["blocks"]) ? args["blocks"] as DocxBlock[] : [];
    const content = typeof args["content"] === "string" ? String(args["content"]) : "";

    if (blocks.length === 0 && !content.trim()) {
      return fail("either content or blocks is required");
    }

    const resolvedRes = await resolveOutputFile(args, ctx, ".docx", title || "document");
    if (!resolvedRes.ok) return fail(resolvedRes.error);

    const given = JSON.stringify([title, blocks.length > 0 ? blocks : content]);
    const refusal = await overwriteGuard(resolvedRes.resolved, resolvedRes.relativePath, overwrite)
      ?? refuseMarkOverSecret(resolvedRes, ctx.workspacePath, given);
    if (refusal) return fail(refusal);

    const renderableBlocks = blocks.length > 0
      ? blocks
      : markdownToBlocks(content);

    const paragraphs: (Paragraph | Table)[] = [];
    // What was written, block by block, for the result: the writer's evidence of what the file
    // holds, without a second call (read_file shows the document itself).
    const written: DocxBlock[] = [];
    const skipped: string[] = [];
    if (title && (renderableBlocks.length === 0 || renderableBlocks[0]?.type !== "heading" || renderableBlocks[0]?.level !== 1)) {
      paragraphs.push(buildHeadingParagraph(title, 1, "left"));
      written.push({ type: "heading", level: 1, text: title });
    }
    let numberedLists = 0;
    for (const block of renderableBlocks) {
      try {
        // Each numbered list is its own instance, so the next one starts at 1 again.
        const built = buildBlock(block, block?.type === "numbered" ? numberedLists : 0);
        const parts = Array.isArray(built) ? built : built ? [built] : [];
        if (parts.length === 0) {
          skipped.push(String(block?.type ?? "untyped"));
          continue;
        }
        paragraphs.push(...parts);
        written.push(block);
        if (block.type === "numbered") numberedLists++;
      } catch (err) {
        return fail(`block render failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    let buffer: Buffer;
    try {
      const doc = new DocxDocument({
        creator: author || PRODUCT.name,
        title: title || undefined,
        numbering: DOCX_NUMBERING,
        styles: DOCX_STYLES,
        sections: [{ properties: {}, children: paragraphs }],
      });
      buffer = await Packer.toBuffer(doc);
    } catch (err) {
      log.error({ err }, "docx packer failed");
      return fail(`docx packer failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      await mkdir(dirname(resolvedRes.resolved), { recursive: true });
      await writeFile(resolvedRes.resolved, buffer);
    } catch (err) {
      return fail(`Failed to write .docx: ${String(err)}`);
    }

    return {
      success: true,
      output: `DOCX saved to ${resolvedRes.relativePath} (${buffer.byteLength} bytes). ${describeDocxContents(written, skipped)}${markWrittenNote(given)}`,
      metadata: {
        artifactKind: "document",
        outputPath: resolvedRes.relativePath,
        format: "docx",
        title: title || undefined,
        bytes: buffer.byteLength,
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        previewMode: "download",
      },
    };
  },
});

function markdownToBlocks(md: string): DocxBlock[] {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const blocks: DocxBlock[] = [];
  let i = 0;
  let paraBuf: string[] = [];

  function flushPara() {
    if (paraBuf.length === 0) return;
    blocks.push({ type: "paragraph", text: paraBuf.join(" ") });
    paraBuf = [];
  }

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (/^\s*$/.test(line)) {
      flushPara();
      i++;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushPara();
      const level = Math.min(6, heading[1]!.length) as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({ type: "heading", level, text: heading[2]!.trim() });
      i++;
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      flushPara();
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      blocks.push({ type: "bullets", items });
      continue;
    }
    const header = tableHeaderAt(lines, i);
    if (header) {
      flushPara();
      const rows: string[][] = [header];
      i += 2;
      while (i < lines.length && (lines[i] ?? "").includes("|") && !/^\s*$/.test(lines[i] ?? "")) {
        const cells = splitTableRow(lines[i] ?? "");
        rows.push(header.map((_, column) => cells[column] ?? ""));
        i++;
      }
      blocks.push({ type: "table", rows });
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      flushPara();
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push({ type: "numbered", items });
      continue;
    }
    paraBuf.push(line);
    i++;
  }
  flushPara();
  return blocks;
}

const TABLE_SEPARATOR_CELL_RE = /^\s*:?-{3,}:?\s*$/;

/** A Markdown table row's cells, without the outer pipes; `\|` stays a literal pipe in a cell. */
function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  return row.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

/**
 * The header cells when a Markdown pipe table starts at `lines[at]`: a row with a pipe, then a
 * separator row (`| --- | :---: |`) with a pipe and as many cells. Models write tables this way
 * in `content`; without this they came out as one paragraph of pipes.
 */
function tableHeaderAt(lines: readonly string[], at: number): string[] | null {
  const line = lines[at] ?? "";
  const separator = lines[at + 1] ?? "";
  if (!line.includes("|") || !separator.includes("|")) return null;
  const separatorCells = splitTableRow(separator);
  if (!separatorCells.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell))) return null;
  const header = splitTableRow(line);
  return header.length === separatorCells.length ? header : null;
}

const CONTENTS_TEXT_CHARS = 60;
const CONTENTS_MAX_PARTS = 20;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > CONTENTS_TEXT_CHARS ? `${flat.slice(0, CONTENTS_TEXT_CHARS - 1)}…` : flat;
}

/**
 * The written document's structure in one line, e.g. `Contents: heading 1 "Title"; numbered list,
 * 5 items; table, 2 rows × 3 columns (first row is the header).` Runs of paragraphs count as one
 * part. Blocks that rendered nothing are named, so a dropped table shows up as dropped.
 */
function describeDocxContents(written: readonly DocxBlock[], skipped: readonly string[] = []): string {
  const parts: string[] = [];
  let paragraphRun = 0;
  const flushParagraphs = () => {
    if (paragraphRun > 0) parts.push(paragraphRun === 1 ? "1 paragraph" : `${paragraphRun} paragraphs`);
    paragraphRun = 0;
  };
  for (const block of written) {
    if (block.type === "paragraph") {
      paragraphRun++;
      continue;
    }
    flushParagraphs();
    switch (block.type) {
      case "heading": parts.push(`heading ${block.level ?? 1} "${clip(inlineMarkdownPlain(block.text ?? ""))}"`); break;
      case "bullets": parts.push(`bulleted list, ${block.items?.length ?? 0} items`); break;
      case "numbered": parts.push(`numbered list, ${block.items?.length ?? 0} items`); break;
      case "table": {
        const rows = block.rows ?? [];
        parts.push(`table, ${rows.length} rows × ${rows[0]?.length ?? 0} columns (first row is the header)`);
        break;
      }
      case "image": parts.push("image"); break;
      case "page_break": parts.push("page break"); break;
    }
  }
  flushParagraphs();
  const shown = parts.length > CONTENTS_MAX_PARTS
    ? [...parts.slice(0, CONTENTS_MAX_PARTS), `… ${parts.length - CONTENTS_MAX_PARTS} more`]
    : parts;
  const contents = `Contents: ${shown.join("; ") || "nothing"}.`;
  return skipped.length > 0
    ? `${contents} Not written, empty or of an unknown type: ${skipped.join(", ")}.`
    : contents;
}

/**
 * A line's inline Markdown as Word runs (markdown-inline.ts): `**Datum**` is bold, not asterisks.
 * `bold` makes every run bold, as in a header cell or a heading.
 */
function inlineRuns(text: string, base: { bold?: boolean } = {}): ParagraphChild[] {
  return inlineMarkdownRuns(text).map((run) => {
    const textRun = new TextRun({
      text: run.text,
      ...(base.bold || run.bold ? { bold: true } : {}),
      ...(run.italics ? { italics: true } : {}),
      ...(run.code ? { font: "Consolas" } : {}),
      ...(run.link ? { style: "Hyperlink" } : {}),
    });
    return run.link ? new ExternalHyperlink({ link: run.link, children: [textRun] }) : textRun;
  });
}

function buildBlock(block: DocxBlock, listInstance = 0): Paragraph | Table | Paragraph[] | null {
  switch (block?.type) {
    case "heading": {
      const level = (block.level ?? 1) as 1 | 2 | 3 | 4 | 5 | 6;
      return buildHeadingParagraph(block.text ?? "", level, block.alignment ?? "left");
    }
    case "paragraph":
      return new Paragraph({
        style: NORMAL_STYLE_ID,
        children: inlineRuns(block.text ?? ""),
        alignment: alignmentFor(block.alignment),
      });
    case "bullets":
      return (block.items ?? []).map((item) =>
        new Paragraph({
          children: inlineRuns(item),
          bullet: { level: 0 },
        }),
      );
    case "numbered":
      return (block.items ?? []).map((item) =>
        new Paragraph({
          children: inlineRuns(item),
          numbering: { reference: NUMBERED_LIST_REFERENCE, level: 0, instance: listInstance },
        }),
      );
    case "table": {
      const rows = block.rows ?? [];
      if (rows.length === 0) return null;
      const cellWidthPercent = Math.floor(100 / Math.max(1, rows[0]?.length ?? 1));
      const tableRows = rows.map((row, rowIdx) =>
        new TableRow({
          // The header row is marked as one, so it repeats across pages and a reader of the
          // file (a .docx-to-text conversion, a screen reader) sees it as the header.
          ...(rowIdx === 0 ? { tableHeader: true } : {}),
          children: row.map((cell) =>
            new TableCell({
              width: { size: cellWidthPercent, type: WidthType.PERCENTAGE },
              children: [new Paragraph({
                style: NORMAL_STYLE_ID,
                children: inlineRuns(cell, { bold: rowIdx === 0 }),
              })],
            }),
          ),
        }),
      );
      return new Table({
        rows: tableRows,
        width: { size: 100, type: WidthType.PERCENTAGE },
      });
    }
    case "page_break":
      return new Paragraph({ style: NORMAL_STYLE_ID, children: [new TextRun({ text: "", break: 1 })], pageBreakBefore: true });
    case "image": {
      const base64 = block.imagePathBase64 ?? "";
      if (!base64) return null;
      const data = Buffer.from(base64, "base64");
      const width = Math.max(8, Math.trunc(block.imageWidthPt ?? 320));
      const height = Math.max(8, Math.trunc(block.imageHeightPt ?? 200));
      const imageType = imageTypeFromMime(block.imageMime);
      return new Paragraph({
        style: NORMAL_STYLE_ID,
        children: [
          new ImageRun({
            data,
            type: imageType,
            transformation: { width, height },
          } as ConstructorParameters<typeof ImageRun>[0]),
        ],
        alignment: alignmentFor(block.alignment),
      });
    }
  }
  return null;
}

function imageTypeFromMime(mime?: string): "png" | "jpg" | "gif" | "bmp" {
  switch ((mime ?? "").toLowerCase()) {
    case "image/png": return "png";
    case "image/jpeg":
    case "image/jpg": return "jpg";
    case "image/gif": return "gif";
    case "image/bmp": return "bmp";
    default: return "png";
  }
}

function buildHeadingParagraph(text: string, level: 1 | 2 | 3 | 4 | 5 | 6, alignment: "left" | "center" | "right"): Paragraph {
  const headingMap: Record<number, (typeof HeadingLevel)[keyof typeof HeadingLevel]> = {
    1: HeadingLevel.HEADING_1,
    2: HeadingLevel.HEADING_2,
    3: HeadingLevel.HEADING_3,
    4: HeadingLevel.HEADING_4,
    5: HeadingLevel.HEADING_5,
    6: HeadingLevel.HEADING_6,
  };
  return new Paragraph({
    heading: headingMap[level],
    children: inlineRuns(text, { bold: true }),
    alignment: alignmentFor(alignment),
  });
}

function alignmentFor(value?: string): (typeof AlignmentType)[keyof typeof AlignmentType] | undefined {
  switch (value) {
    case "center": return AlignmentType.CENTER;
    case "right": return AlignmentType.RIGHT;
    case "left": return AlignmentType.LEFT;
    default: return undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// generate_pptx
// ─────────────────────────────────────────────────────────────────────────────

interface SlideSpec {
  layout?: "title" | "title-content" | "two-column" | "section-divider" | "blank";
  title?: string;
  subtitle?: string;
  bullets?: string[];
  body?: string;
  leftBullets?: string[];
  rightBullets?: string[];
  imageBase64?: string;
  imageMime?: string;
  notes?: string;
}

registerTool({
  name: "generate_pptx",
  description:
    "Generate a PowerPoint .pptx in the workspace from a structured slide list. Each slide picks a layout (title, title-content, two-column, section-divider, blank) and provides title/subtitle/bullets/body/imageBase64 fields appropriate for that layout. Best for kickoffs, status decks, training material, and any deliverable that needs to open in PowerPoint.",
  embeddingDescription:
    "pptx powerpoint slides generate write deck presentation kickoff training office Folie erstellen",
  parameters: {
    type: "object",
    properties: {
      title: {
        type: "string",
        description: "Deck title (used in document properties and the default first-slide header when slides is omitted).",
      },
      author: {
        type: "string",
        description: "Optional author name embedded in document properties.",
      },
      slides: {
        type: "array",
        description: "Slide list. Each: {layout, title?, subtitle?, bullets[]?, body?, leftBullets[]?, rightBullets[]?, imageBase64?, imageMime?, notes?}.",
        items: { type: "object" },
      },
      output_file: {
        type: "string",
        description: "Workspace-relative output path (must end in .pptx).",
      },
      overwrite: {
        type: "boolean",
        description: "When false, fail instead of overwriting an existing file. Default true.",
      },
    },
    required: ["slides"],
  },
  async execute(args, ctx) {
    const slides = Array.isArray(args["slides"]) ? args["slides"] as SlideSpec[] : [];
    if (slides.length === 0) return fail("slides must be a non-empty array");

    const title = typeof args["title"] === "string" ? String(args["title"]).trim() : "";
    const author = typeof args["author"] === "string" ? String(args["author"]).trim() : "";
    const overwrite = args["overwrite"] !== false;

    const resolvedRes = await resolveOutputFile(args, ctx, ".pptx", title || "deck");
    if (!resolvedRes.ok) return fail(resolvedRes.error);

    const given = JSON.stringify(slides);
    const refusal = await overwriteGuard(resolvedRes.resolved, resolvedRes.relativePath, overwrite)
      ?? refuseMarkOverSecret(resolvedRes, ctx.workspacePath, given);
    if (refusal) return fail(refusal);

    const pptx = new PptxGenJS();
    if (title) pptx.title = title;
    if (author) pptx.author = author;

    for (const slide of slides) {
      const s = pptx.addSlide();
      const layout = slide.layout ?? "title-content";
      switch (layout) {
        case "title":
          if (slide.title) s.addText(slide.title, { x: 0.5, y: 2.5, w: 9, h: 1.2, fontSize: 36, bold: true, align: "center" });
          if (slide.subtitle) s.addText(slide.subtitle, { x: 0.5, y: 3.8, w: 9, h: 0.8, fontSize: 18, color: "595959", align: "center" });
          break;
        case "section-divider":
          s.background = { color: "1F2937" };
          if (slide.title) s.addText(slide.title, { x: 0.5, y: 2.8, w: 9, h: 1.4, fontSize: 32, bold: true, color: "FFFFFF", align: "center" });
          if (slide.subtitle) s.addText(slide.subtitle, { x: 0.5, y: 4.0, w: 9, h: 0.6, fontSize: 16, color: "D1D5DB", align: "center" });
          break;
        case "two-column": {
          if (slide.title) s.addText(slide.title, { x: 0.5, y: 0.4, w: 9, h: 0.8, fontSize: 24, bold: true });
          const leftItems = (slide.leftBullets ?? []).map((b) => ({ text: b, options: { bullet: true } as Record<string, unknown> }));
          const rightItems = (slide.rightBullets ?? []).map((b) => ({ text: b, options: { bullet: true } as Record<string, unknown> }));
          if (leftItems.length > 0) s.addText(leftItems, { x: 0.5, y: 1.4, w: 4.4, h: 5.5, fontSize: 14 });
          if (rightItems.length > 0) s.addText(rightItems, { x: 5.1, y: 1.4, w: 4.4, h: 5.5, fontSize: 14 });
          break;
        }
        case "blank":
          if (slide.body) s.addText(slide.body, { x: 0.5, y: 0.5, w: 9, h: 6.5, fontSize: 14 });
          break;
        case "title-content":
        default: {
          if (slide.title) s.addText(slide.title, { x: 0.5, y: 0.4, w: 9, h: 0.8, fontSize: 24, bold: true });
          if (slide.bullets && slide.bullets.length > 0) {
            const items = slide.bullets.map((b) => ({ text: b, options: { bullet: true } as Record<string, unknown> }));
            s.addText(items, { x: 0.5, y: 1.4, w: 9, h: 5.5, fontSize: 14 });
          } else if (slide.body) {
            s.addText(slide.body, { x: 0.5, y: 1.4, w: 9, h: 5.5, fontSize: 14 });
          }
          if (slide.imageBase64) {
            const mime = slide.imageMime ?? "image/png";
            s.addImage({ data: `data:${mime};base64,${slide.imageBase64}`, x: 6, y: 1.4, w: 3.5, h: 3.5 });
          }
          break;
        }
      }
      if (slide.notes) {
        s.addNotes(slide.notes);
      }
    }

    let buffer: Buffer;
    try {
      const data = await pptx.write({ outputType: "nodebuffer" }) as Buffer;
      buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    } catch (err) {
      return fail(`pptx writer failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      await mkdir(dirname(resolvedRes.resolved), { recursive: true });
      await writeFile(resolvedRes.resolved, buffer);
    } catch (err) {
      return fail(`Failed to write .pptx: ${String(err)}`);
    }

    return {
      success: true,
      output: `PPTX with ${slides.length} slide(s) saved to ${resolvedRes.relativePath} (${buffer.byteLength} bytes).${markWrittenNote(given)}`,
      metadata: {
        artifactKind: "document",
        outputPath: resolvedRes.relativePath,
        format: "pptx",
        slideCount: slides.length,
        bytes: buffer.byteLength,
        contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        previewMode: "download",
      },
    };
  },
});
