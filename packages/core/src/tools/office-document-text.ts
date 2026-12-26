/**
 * A .docx or .pptx as text, the way Word and PowerPoint lay it out.
 *
 * read_file refused a .docx, so the writer of one could not see what it had written. On
 * 2026-12-07 content_writer generated a correct Word document, could not read it back, and so
 * generated it again: refused, as the file existed, it then wrote a `_v2` copy, a zip of both and a
 * README (three generate_docx calls, about 75 s more than one). The e2e content checks read the
 * delivered document the same way (e2e/artifact-text.ts).
 *
 * A .docx reads as Markdown-like lines:
 *
 *   # Heading 1            (## for Heading 2 …; a Title paragraph is #)
 *   1. numbered item       (the number Word shows: counted per list, restarted where Word restarts)
 *   - bulleted item        (two spaces of indent per list level)
 *   | a | b |              (a table row; `| --- |` follows a row marked as the header row)
 *   plain paragraph
 *
 * A paragraph whose numbering points nowhere gets no marker, as Word shows it. A .pptx reads as
 * `## Slide N` and the slide's text lines, and where the slide has speaker notes, `Speaker notes:`
 * and their lines. Deterministic and in-process: no conversion service.
 *
 * The files are the user's, read in the gateway, so the reading is bounded: an entry inflates to
 * at most ZIP_ENTRY_MAX_BYTES and a document to ZIP_DOCUMENT_MAX_BYTES in all, and every element is
 * found by a forward scan, so a document of unclosed tags costs a pass, not a pass per tag.
 */
import { inflateRawSync } from "node:zlib";

/** The extensions officeDocumentText reads. */
export const OFFICE_TEXT_EXTENSIONS: ReadonlySet<string> = new Set([".docx", ".pptx"]);

/** Inflated bytes per ZIP entry, and per document across its entries. */
export const ZIP_ENTRY_MAX_BYTES = 32 * 1024 * 1024;
export const ZIP_DOCUMENT_MAX_BYTES = 96 * 1024 * 1024;

/** How many bytes a document's entries may inflate to, each and in all. */
export interface ZipReadLimits { entryBytes: number; documentBytes: number }

const DEFAULT_LIMITS: ZipReadLimits = { entryBytes: ZIP_ENTRY_MAX_BYTES, documentBytes: ZIP_DOCUMENT_MAX_BYTES };

/** The document's text; throws when it is not a readable document of that type. */
export function officeDocumentText(bytes: Uint8Array, extension: string, limits: ZipReadLimits = DEFAULT_LIMITS): string {
  const zip = new ZipReader(bytes, limits);
  if (extension === ".docx") return docxText(zip);
  if (extension === ".pptx") return pptxText(zip);
  throw new Error(`no document reading for ${extension || "a file without an extension"}`);
}

// ─── ZIP ─────────────────────────────────────────────────────────────────────

interface ZipEntry { name: string; method: number; compressedSize: number; localHeader: number }

class ZipReader {
  readonly entries: ZipEntry[];
  /** The first entry of each name: to walk through all of them for each slide took seconds in a very long deck. */
  private readonly byName = new Map<string, ZipEntry>();
  private readonly view: Buffer;
  private inflatedBudget: number;

  constructor(bytes: Uint8Array, private readonly limits: ZipReadLimits) {
    this.view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.inflatedBudget = limits.documentBytes;
    this.entries = this.readEntries();
    for (const entry of this.entries) if (!this.byName.has(entry.name)) this.byName.set(entry.name, entry);
  }

  private readEntries(): ZipEntry[] {
    const view = this.view;
    let eocd = -1;
    for (let i = view.length - 22; i >= Math.max(0, view.length - (0xffff + 22)); i--) {
      if (view.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("not a ZIP container (no end of central directory)");
    const count = view.readUInt16LE(eocd + 10);
    let at = view.readUInt32LE(eocd + 16);
    const entries: ZipEntry[] = [];
    for (let n = 0; n < count; n++) {
      if (at + 46 > view.length || view.readUInt32LE(at) !== 0x02014b50) throw new Error("ZIP central directory is truncated");
      const nameLength = view.readUInt16LE(at + 28);
      entries.push({
        name: view.toString("utf8", at + 46, at + 46 + nameLength),
        method: view.readUInt16LE(at + 10),
        compressedSize: view.readUInt32LE(at + 20),
        localHeader: view.readUInt32LE(at + 42),
      });
      at += 46 + nameLength + view.readUInt16LE(at + 30) + view.readUInt16LE(at + 32);
    }
    return entries;
  }

  /** One entry as UTF-8 text, or null when the container has no such entry. */
  text(name: string): string | null {
    const entry = this.byName.get(name);
    if (!entry) return null;
    const view = this.view;
    const start = entry.localHeader + 30 + view.readUInt16LE(entry.localHeader + 26) + view.readUInt16LE(entry.localHeader + 28);
    const data = view.subarray(start, start + entry.compressedSize);
    let bytes: Buffer;
    if (entry.method === 0) bytes = data;
    else if (entry.method === 8) {
      const limit = Math.min(this.limits.entryBytes, this.inflatedBudget);
      if (limit <= 0) throw new Error(`the document inflates past its ${this.limits.documentBytes}-byte read limit`);
      try {
        bytes = inflateRawSync(data, { maxOutputLength: limit });
      } catch (err) {
        if (err instanceof RangeError) throw new Error(`${name} inflates past the ${limit}-byte read limit`);
        throw err;
      }
    } else throw new Error(`${name} uses ZIP compression method ${entry.method}`);
    this.inflatedBudget -= bytes.length;
    return bytes.toString("utf8");
  }
}

// ─── XML bits ────────────────────────────────────────────────────────────────

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) return String.fromCodePoint(Number.parseInt(lower.slice(2), 16));
    if (lower.startsWith("#")) return String.fromCodePoint(Number.parseInt(lower.slice(1), 10));
    return ({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" } as Record<string, string>)[lower] ?? "";
  });
}

/** Where the start tag of `tag` that begins at `at` ends, or -1 when `at` begins another name
 *  (`<w:p` is not `<w:pPr`). */
function startTagEnd(xml: string, tag: string, at: number): number {
  const next = xml[at + tag.length + 1];
  if (next !== ">" && next !== "/" && next !== " " && next !== "\t" && next !== "\n" && next !== "\r") return -1;
  return xml.indexOf(">", at);
}

/**
 * Each `<tag …>…</tag>` (or `<tag …/>`) in `xml`, in order, found by a forward scan. An element
 * ends at the first close of its name, as a lazy match would end it; with no close left the scan
 * stops. Elements of the same name inside it are not yielded on their own. With `idAttribute`, a
 * start tag without it is passed over and the scan goes on inside it: a hand-built numbering part
 * whose root is a `<w:num>` still yields the `<w:num w:numId="1">` in it.
 */
function* elements(xml: string, tag: string, idAttribute?: string): Generator<string> {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let from = 0;
  while (from < xml.length) {
    const at = xml.indexOf(open, from);
    if (at < 0) return;
    const tagEnd = startTagEnd(xml, tag, at);
    if (tagEnd < 0) { from = at + open.length; continue; }
    if (idAttribute && attrOf(xml.slice(at, tagEnd + 1), idAttribute) === undefined) { from = tagEnd + 1; continue; }
    if (xml[tagEnd - 1] === "/") { yield xml.slice(at, tagEnd + 1); from = tagEnd + 1; continue; }
    const end = xml.indexOf(close, tagEnd);
    if (end < 0) return;
    yield xml.slice(at, end + close.length);
    from = end + close.length;
  }
}

/** The start tag of the first `tag` in `xml`, or undefined. */
function startTag(xml: string, tag: string): string | undefined {
  let from = 0;
  for (;;) {
    const at = xml.indexOf(`<${tag}`, from);
    if (at < 0) return undefined;
    const end = startTagEnd(xml, tag, at);
    if (end >= 0) return xml.slice(at, end + 1);
    from = at + tag.length + 1;
  }
}

const attrOf = (tagXml: string | undefined, name: string): string | undefined => {
  if (!tagXml) return undefined;
  const needle = `${name}="`;
  for (let at = tagXml.indexOf(needle); at >= 0; at = tagXml.indexOf(needle, at + 1)) {
    if (!/\s/.test(tagXml[at - 1] ?? "")) continue; // `w:val=` inside `xw:val=` is another name
    const start = at + needle.length;
    const end = tagXml.indexOf("\"", start);
    return end < 0 ? undefined : tagXml.slice(start, end);
  }
  return undefined;
};

/** The w:val of the first `tag` in `xml`. */
const valOf = (xml: string, tag: string): string | undefined => attrOf(startTag(xml, tag), "w:val");

/** A toggle property is on when present without val="false"/"0"/"off". */
const toggleOn = (xml: string, tag: string): boolean => {
  const tagXml = startTag(xml, tag);
  if (!tagXml) return false;
  const value = attrOf(tagXml, "w:val");
  return value === undefined || !["false", "0", "off"].includes(value.toLowerCase());
};

// ─── DOCX ────────────────────────────────────────────────────────────────────

interface NumberingLevel { format: string; start: number }
interface Numbering {
  abstracts: Map<string, Map<number, NumberingLevel>>;
  nums: Map<string, { abstractId: string; startOverrides: Map<number, number> }>;
}

function parseNumbering(xml: string): Numbering {
  const abstracts = new Map<string, Map<number, NumberingLevel>>();
  for (const abstract of elements(xml, "w:abstractNum", "w:abstractNumId")) {
    const levels = new Map<number, NumberingLevel>();
    for (const level of elements(abstract, "w:lvl", "w:ilvl")) {
      levels.set(Number(attrOf(startTag(level, "w:lvl"), "w:ilvl") ?? "0"), {
        format: valOf(level, "w:numFmt") ?? "decimal",
        start: Number(valOf(level, "w:start") ?? "1"),
      });
    }
    abstracts.set(attrOf(startTag(abstract, "w:abstractNum"), "w:abstractNumId") ?? "", levels);
  }
  const nums = new Map<string, { abstractId: string; startOverrides: Map<number, number> }>();
  for (const num of elements(xml, "w:num", "w:numId")) {
    const startOverrides = new Map<number, number>();
    for (const override of elements(num, "w:lvlOverride", "w:ilvl")) {
      const start = valOf(override, "w:startOverride");
      if (start !== undefined && /^\d+$/.test(start)) startOverrides.set(Number(attrOf(startTag(override, "w:lvlOverride"), "w:ilvl") ?? "0"), Number(start));
    }
    nums.set(attrOf(startTag(num, "w:num"), "w:numId") ?? "", { abstractId: valOf(num, "w:abstractNumId") ?? "", startOverrides });
  }
  return { abstracts, nums };
}

/** The paragraphs and tables directly in the body, in order; the content of other wrappers (a
 *  content control, say) is walked through. */
function* bodyElements(body: string): Generator<{ kind: "p" | "tbl"; xml: string }> {
  const opener = /<w:(p|tbl)(?=[\s>/])/g;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(body)) !== null) {
    const start = match.index;
    if (match[1] === "p") {
      const tagEnd = body.indexOf(">", start);
      if (tagEnd < 0) return;
      if (body[tagEnd - 1] === "/") {
        yield { kind: "p", xml: body.slice(start, tagEnd + 1) };
        opener.lastIndex = tagEnd + 1;
        continue;
      }
      const end = body.indexOf("</w:p>", start);
      const stop = end < 0 ? body.length : end + "</w:p>".length;
      yield { kind: "p", xml: body.slice(start, stop) };
      opener.lastIndex = stop;
    } else {
      // Tables nest: find the close that balances this open.
      const tags = /<w:tbl(?=[\s>])|<\/w:tbl>/g;
      tags.lastIndex = start;
      let depth = 0;
      let stop = body.length;
      let tag: RegExpExecArray | null;
      while ((tag = tags.exec(body)) !== null) {
        depth += tag[0] === "</w:tbl>" ? -1 : 1;
        if (depth === 0) { stop = tag.index + tag[0].length; break; }
      }
      yield { kind: "tbl", xml: body.slice(start, stop) };
      opener.lastIndex = stop;
    }
  }
}

function runText(paragraphXml: string): string {
  let text = "";
  for (const [token, content] of paragraphXml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>/g)) {
    if (token.startsWith("<w:tab")) text += "\t";
    else if (token.startsWith("<w:br")) text += " ";
    else text += decodeXml(content ?? "");
  }
  return text;
}

class ListCounter {
  /** abstract numbering id -> the current count per level. */
  private readonly counts = new Map<string, number[]>();
  private readonly startedNums = new Set<string>();

  constructor(private readonly numbering: Numbering) {}

  /** The marker Word shows for a paragraph on list `numId` at `level`, or null when the
   *  reference resolves to no numbering. */
  marker(numId: string, level: number): string | null {
    const num = this.numbering.nums.get(numId);
    const definition = num ? this.numbering.abstracts.get(num.abstractId)?.get(level) : undefined;
    if (!num || !definition) return null;
    if (definition.format === "none") return "";
    if (definition.format === "bullet") return "- ";
    const counts = this.counts.get(num.abstractId) ?? [];
    // A list instance that overrides its start restarts the count where it is first used.
    if (!this.startedNums.has(numId)) {
      this.startedNums.add(numId);
      const override = num.startOverrides.get(level);
      if (override !== undefined) counts[level] = override - 1;
    }
    counts[level] = (counts[level] ?? definition.start - 1) + 1;
    counts.length = level + 1; // deeper levels start again under a new item
    this.counts.set(num.abstractId, counts);
    return `${counts[level]}. `;
  }
}

/** Style id -> style name. A localized Word names its ids in the local language (`berschrift1`),
 *  while the built-in names stay `heading 1`, `Title`. */
function parseStyleNames(xml: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const style of elements(xml, "w:style", "w:styleId")) {
    const id = attrOf(startTag(style, "w:style"), "w:styleId");
    const name = valOf(style, "w:name");
    if (id && name) names.set(id, name);
  }
  return names;
}

function paragraphLine(xml: string, lists: ListCounter, styleNames: ReadonlyMap<string, string>): string {
  const text = runText(xml);
  const styleId = valOf(xml, "w:pStyle") ?? "";
  const style = styleNames.get(styleId) ?? styleId;
  const heading = /^heading\s*(\d)$/i.exec(style)?.[1];
  const prefix = heading ? `${"#".repeat(Number(heading))} ` : /^title$/i.test(style) ? "# " : "";
  const numId = valOf(xml, "w:numId");
  if (numId === undefined) return `${prefix}${text}`;
  const level = Number(valOf(xml, "w:ilvl") ?? "0");
  const marker = lists.marker(numId, level);
  return marker === null ? `${prefix}${text}` : `${prefix}${"  ".repeat(level)}${marker}${text}`;
}

function tableLines(xml: string): string[] {
  const lines: string[] = [];
  for (const row of elements(xml, "w:tr")) {
    const cells = [...elements(row, "w:tc")].map((cell) =>
      [...elements(cell, "w:p")].map((paragraph) => runText(paragraph).trim()).filter(Boolean).join(" "));
    lines.push(`| ${cells.join(" | ")} |`);
    const properties = [...elements(row, "w:trPr")][0] ?? "";
    if (toggleOn(properties, "w:tblHeader")) lines.push(`|${" --- |".repeat(cells.length)}`);
  }
  return lines;
}

function docxText(zip: ZipReader): string {
  const document = zip.text("word/document.xml");
  if (document === null) throw new Error("word/document.xml is missing");
  const lists = new ListCounter(parseNumbering(zip.text("word/numbering.xml") ?? ""));
  const styleNames = parseStyleNames(zip.text("word/styles.xml") ?? "");
  const bodyStart = document.indexOf("<w:body>");
  const bodyEnd = document.lastIndexOf("</w:body>");
  const body = bodyStart >= 0 && bodyEnd > bodyStart ? document.slice(bodyStart + "<w:body>".length, bodyEnd) : document;
  const lines: string[] = [];
  for (const element of bodyElements(body)) {
    if (element.kind === "tbl") lines.push(...tableLines(element.xml));
    else lines.push(paragraphLine(element.xml, lists, styleNames));
  }
  return lines.join("\n");
}

// ─── PPTX ────────────────────────────────────────────────────────────────────

/** The text of each paragraph in `xml`, a slide or a shape. Notes can hold line ends within a paragraph. */
function* paragraphTexts(xml: string): Generator<string> {
  for (const paragraph of elements(xml, "a:p")) {
    const text = [...paragraph.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(([, run]) => decodeXml(run ?? "")).join("");
    const lines = text.replace(/\r\n?/g, "\n").trim();
    if (lines) yield lines;
  }
}

/**
 * The speaker notes of a slide. Its relations name the part they are in, whose number is not the slide's:
 * PowerPoint counts these parts in the order they were made. Beside the notes the part holds the page number.
 */
function* speakerNotes(zip: ZipReader, slideName: string): Generator<string> {
  const relations = zip.text(`${slideName.replace("/slides/", "/slides/_rels/")}.rels`) ?? "";
  const relation = [...elements(relations, "Relationship")].find((each) => attrOf(each, "Type")?.endsWith("/notesSlide"));
  const target = attrOf(relation, "Target");
  if (!target) return;
  for (const shape of elements(zip.text(`ppt/notesSlides/${target.split("/").at(-1)}`) ?? "", "p:sp")) {
    if (attrOf(startTag(shape, "p:ph"), "type") === "body") yield* paragraphTexts(shape);
  }
}

function pptxText(zip: ZipReader): string {
  const slides = zip.entries
    .map((entry) => ({ entry, n: Number(/^ppt\/slides\/slide(\d+)\.xml$/.exec(entry.name)?.[1] ?? Number.NaN) }))
    .filter((slide) => Number.isFinite(slide.n))
    .sort((a, b) => a.n - b.n);
  const lines: string[] = [];
  for (const { entry, n } of slides) {
    lines.push(`## Slide ${n}`);
    for (const text of paragraphTexts(zip.text(entry.name) ?? "")) lines.push(text);
    const notes = [...speakerNotes(zip, entry.name)];
    if (notes.length > 0) lines.push("Speaker notes:", notes.join("\n"));
  }
  return lines.join("\n");
}
