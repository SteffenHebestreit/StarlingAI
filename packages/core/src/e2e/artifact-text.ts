/**
 * A delivered file as text, for the content checks (`expect.artifacts.content`).
 *
 * The suite checked that a .docx was DELIVERED, never what it said. On 2026-12-07 every lab run of
 * the Word-document scenario "passed" with its five rules unnumbered and its table written as one
 * paragraph of pipes. A check needs the document as a reader sees it, so a .docx is read here the
 * way Word lays it out, as Markdown-like lines:
 *
 *   # Heading 1            (## for Heading 2 …; a Title paragraph is #)
 *   1. numbered item       (the number Word shows: counted per list, restarted where Word restarts)
 *   - bulleted item        (two spaces of indent per list level)
 *   | a | b |              (a table row; `| --- |` follows a row marked as the header row)
 *   plain paragraph
 *
 * A paragraph whose numbering points nowhere gets no marker, as Word shows it. A .pptx reads as
 * `## Slide N` and the slide's text lines; text formats read as they are. Deterministic and
 * in-process: no conversion service, so a check means the same thing everywhere.
 */
import { extname } from "node:path";
import { inflateRawSync } from "node:zlib";

/** Larger files are not read; the check reports them as unread. */
export const ARTIFACT_TEXT_MAX_BYTES = 32 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([
  ".md", ".markdown", ".txt", ".html", ".htm", ".css", ".js", ".mjs", ".ts", ".json", ".csv", ".tsv",
  ".svg", ".xml", ".yaml", ".yml", ".mmd", ".mermaid", ".py", ".sh",
]);

export type ArtifactText = { text: string } | { error: string };

export function artifactTextOf(bytes: Uint8Array, filename: string): ArtifactText {
  const ext = extname(filename).toLowerCase();
  if (bytes.byteLength > ARTIFACT_TEXT_MAX_BYTES) return { error: `${bytes.byteLength} bytes, over the ${ARTIFACT_TEXT_MAX_BYTES} read limit` };
  try {
    if (ext === ".docx") return { text: docxText(bytes) };
    if (ext === ".pptx") return { text: pptxText(bytes) };
    if (TEXT_EXTENSIONS.has(ext)) return { text: Buffer.from(bytes).toString("utf8") };
  } catch (err) {
    return { error: `unreadable ${ext}: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { error: `no text reading for ${ext || "a file without an extension"}` };
}

// ─── ZIP ─────────────────────────────────────────────────────────────────────

interface ZipEntry { name: string; method: number; compressedSize: number; localHeader: number }

function zipEntries(bytes: Uint8Array): ZipEntry[] {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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

/** One entry of a ZIP container as UTF-8 text, or null when it has no such entry. */
export function readZipText(bytes: Uint8Array, name: string, entries = zipEntries(bytes)): string | null {
  const entry = entries.find((candidate) => candidate.name === name);
  if (!entry) return null;
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const start = entry.localHeader + 30 + view.readUInt16LE(entry.localHeader + 26) + view.readUInt16LE(entry.localHeader + 28);
  const data = view.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return data.toString("utf8");
  if (entry.method === 8) return inflateRawSync(data).toString("utf8");
  throw new Error(`${name} uses ZIP compression method ${entry.method}`);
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

const attr = (xml: string, tag: string): string | undefined => xml.match(new RegExp(`<${tag}\\b[^>]*\\bw:val="([^"]*)"`))?.[1];

/** A toggle property is on when present without val="false"/"0"/"off". */
const toggleOn = (xml: string, tag: string): boolean => {
  const match = xml.match(new RegExp(`<${tag}\\b([^>]*)/?>`));
  if (!match) return false;
  const value = match[1]?.match(/\bw:val="([^"]*)"/)?.[1];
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
  for (const [, id, body] of xml.matchAll(/<w:abstractNum\b[^>]*\bw:abstractNumId="([^"]+)"[^>]*>([\s\S]*?)<\/w:abstractNum>/g)) {
    const levels = new Map<number, NumberingLevel>();
    for (const [, level, levelBody] of (body ?? "").matchAll(/<w:lvl\b[^>]*\bw:ilvl="(\d+)"[^>]*>([\s\S]*?)<\/w:lvl>/g)) {
      levels.set(Number(level), {
        format: attr(levelBody ?? "", "w:numFmt") ?? "decimal",
        start: Number(attr(levelBody ?? "", "w:start") ?? "1"),
      });
    }
    abstracts.set(id ?? "", levels);
  }
  const nums = new Map<string, { abstractId: string; startOverrides: Map<number, number> }>();
  for (const [, id, body] of xml.matchAll(/<w:num\b[^>]*\bw:numId="([^"]+)"[^>]*>([\s\S]*?)<\/w:num>/g)) {
    const startOverrides = new Map<number, number>();
    for (const [, level, start] of (body ?? "").matchAll(/<w:lvlOverride\b[^>]*\bw:ilvl="(\d+)"[^>]*>[\s\S]*?<w:startOverride\b[^>]*\bw:val="(\d+)"/g)) {
      startOverrides.set(Number(level), Number(start));
    }
    nums.set(id ?? "", { abstractId: attr(body ?? "", "w:abstractNumId") ?? "", startOverrides });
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
  for (const [, id, body] of xml.matchAll(/<w:style\b[^>]*\bw:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
    const name = attr(body ?? "", "w:name");
    if (id && name) names.set(id, name);
  }
  return names;
}

function paragraphLine(xml: string, lists: ListCounter, styleNames: ReadonlyMap<string, string>): string {
  const text = runText(xml);
  const styleId = attr(xml, "w:pStyle") ?? "";
  const style = styleNames.get(styleId) ?? styleId;
  const heading = /^heading\s*(\d)$/i.exec(style)?.[1];
  const prefix = heading ? `${"#".repeat(Number(heading))} ` : /^title$/i.test(style) ? "# " : "";
  const numId = attr(xml, "w:numId");
  if (numId === undefined) return `${prefix}${text}`;
  const level = Number(attr(xml, "w:ilvl") ?? "0");
  const marker = lists.marker(numId, level);
  return marker === null ? `${prefix}${text}` : `${prefix}${"  ".repeat(level)}${marker}${text}`;
}

function tableLines(xml: string): string[] {
  const lines: string[] = [];
  for (const [row] of xml.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
    const cells = [...row.matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)].map(([cell]) =>
      [...cell.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)].map(([paragraph]) => runText(paragraph).trim()).filter(Boolean).join(" "));
    lines.push(`| ${cells.join(" | ")} |`);
    const properties = row.match(/<w:trPr>[\s\S]*?<\/w:trPr>/)?.[0] ?? "";
    if (toggleOn(properties, "w:tblHeader")) lines.push(`|${" --- |".repeat(cells.length)}`);
  }
  return lines;
}

function docxText(bytes: Uint8Array): string {
  const entries = zipEntries(bytes);
  const document = readZipText(bytes, "word/document.xml", entries);
  if (document === null) throw new Error("word/document.xml is missing");
  const lists = new ListCounter(parseNumbering(readZipText(bytes, "word/numbering.xml", entries) ?? ""));
  const styleNames = parseStyleNames(readZipText(bytes, "word/styles.xml", entries) ?? "");
  const body = document.match(/<w:body>([\s\S]*)<\/w:body>/)?.[1] ?? document;
  const lines: string[] = [];
  for (const element of bodyElements(body)) {
    if (element.kind === "tbl") lines.push(...tableLines(element.xml));
    else lines.push(paragraphLine(element.xml, lists, styleNames));
  }
  return lines.join("\n");
}

// ─── PPTX ────────────────────────────────────────────────────────────────────

function pptxText(bytes: Uint8Array): string {
  const entries = zipEntries(bytes);
  const slides = entries
    .map((entry) => ({ entry, n: Number(/^ppt\/slides\/slide(\d+)\.xml$/.exec(entry.name)?.[1] ?? Number.NaN) }))
    .filter((slide) => Number.isFinite(slide.n))
    .sort((a, b) => a.n - b.n);
  const lines: string[] = [];
  for (const { entry, n } of slides) {
    lines.push(`## Slide ${n}`);
    const xml = readZipText(bytes, entry.name, entries) ?? "";
    for (const [paragraph] of xml.matchAll(/<a:p>[\s\S]*?<\/a:p>|<a:p\s[\s\S]*?<\/a:p>/g)) {
      const text = [...paragraph.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(([, run]) => decodeXml(run ?? "")).join("").trim();
      if (text) lines.push(text);
    }
  }
  return lines.join("\n");
}
