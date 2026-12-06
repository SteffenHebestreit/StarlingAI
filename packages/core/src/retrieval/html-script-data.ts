/**
 * The content a web page fills in with its own scripts.
 *
 * A converter that reads the HTML reads what the HTML says. A page that renders part of itself from
 * data in its scripts says nothing there: an empty table body, an empty list, an empty box a chart
 * is drawn into. Session 7afef123 (2026-12-05) analysed such a page, a camper plan with its cost
 * breakdown, axle loads, 33 open points and a product list all in script literals
 * (`window.CAMPER = { costs: [...], todo1: [...] }` and a 16 KB array in the bundled module). The
 * extracted text had the headings and nothing under them, and the answer listed open points of its
 * own as the document's.
 *
 * So for an HTML document this reads the data literals the inline scripts carry, the arrays and
 * objects made mostly of prose, and appends them in readable form, and it names the sections the
 * page fills in with scripts at the head of the text. It runs nothing: the literals are parsed, not
 * evaluated, so a page's code never executes and never reaches the network. A literal that is code
 * (a shader, a lookup table, an embedded image) or already in the extracted text is left out.
 */

type Literal = string | number | boolean | null | Literal[] | { [key: string]: Literal };

/** A literal is given up past this many characters of source: an embedded blob, not data. */
const MAX_LITERAL_SOURCE_CHARS = 2_000_000;
/** The appendix is held to this; the literals keep their page order. */
const MAX_APPENDIX_CHARS = 60_000;
/** Script source past this, summed over the page's inline scripts, is not searched for literals. */
const MAX_SCRIPT_SOURCE_CHARS = 8_000_000;
const MIN_PROSE_CHARS_PER_LITERAL = 200;
const MIN_PROSE_STRINGS_PER_LITERAL = 3;
export const SCRIPT_DATA_HEADING = "## Data from the page's scripts";

class LiteralParser {
  pos: number;
  private readonly limit: number;

  constructor(private readonly src: string, start: number) {
    this.pos = start;
    this.limit = Math.min(src.length, start + MAX_LITERAL_SOURCE_CHARS);
  }

  private fail(): never {
    throw new Error("not a literal");
  }

  private skip(): void {
    for (;;) {
      if (this.pos >= this.limit) this.fail();
      const c = this.src.charCodeAt(this.pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) { this.pos += 1; continue; }
      if (this.src.startsWith("//", this.pos)) {
        const end = this.src.indexOf("\n", this.pos);
        this.pos = end < 0 ? this.limit : end + 1;
        continue;
      }
      if (this.src.startsWith("/*", this.pos)) {
        const end = this.src.indexOf("*/", this.pos + 2);
        if (end < 0) this.fail();
        this.pos = end + 2;
        continue;
      }
      return;
    }
  }

  value(): Literal {
    this.skip();
    const c = this.src[this.pos];
    if (c === "[") return this.array();
    if (c === "{") return this.object();
    if (c === "\"" || c === "'") return this.string(c);
    if (c === "`") return this.template();
    if (c === "!" && (this.src[this.pos + 1] === "0" || this.src[this.pos + 1] === "1")) {
      this.pos += 2;
      return this.src[this.pos - 1] === "0";
    }
    for (const [word, value] of [["true", true], ["false", false], ["null", null], ["undefined", null]] as const) {
      if (this.src.startsWith(word, this.pos) && !/[\w$]/.test(this.src[this.pos + word.length] ?? "")) {
        this.pos += word.length;
        return value;
      }
    }
    const number = /^-?(?:0x[0-9a-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/i.exec(this.src.slice(this.pos, this.pos + 40));
    if (number && !/[\w$]/.test(this.src[this.pos + number[0].length] ?? "")) {
      this.pos += number[0].length;
      return Number(number[0]);
    }
    return this.fail();
  }

  private array(): Literal[] {
    this.pos += 1;
    const items: Literal[] = [];
    for (;;) {
      this.skip();
      if (this.src[this.pos] === "]") { this.pos += 1; return items; }
      items.push(this.value());
      this.skip();
      const c = this.src[this.pos];
      if (c === ",") { this.pos += 1; continue; }
      if (c === "]") { this.pos += 1; return items; }
      this.fail();
    }
  }

  private object(): { [key: string]: Literal } {
    this.pos += 1;
    const entries: { [key: string]: Literal } = {};
    for (;;) {
      this.skip();
      const c = this.src[this.pos];
      if (c === "}") { this.pos += 1; return entries; }
      let key: string;
      if (c === "\"" || c === "'") key = this.string(c);
      else {
        const word = /^[A-Za-z_$][\w$]*|^\d+/.exec(this.src.slice(this.pos, this.pos + 200));
        if (!word) this.fail();
        key = word[0];
        this.pos += key.length;
      }
      this.skip();
      if (this.src[this.pos] !== ":") this.fail();
      this.pos += 1;
      entries[key] = this.value();
      this.skip();
      const next = this.src[this.pos];
      if (next === ",") { this.pos += 1; continue; }
      if (next === "}") { this.pos += 1; return entries; }
      this.fail();
    }
  }

  private string(quote: string): string {
    this.pos += 1;
    let out = "";
    for (;;) {
      if (this.pos >= this.limit) this.fail();
      const c = this.src[this.pos]!;
      if (c === quote) { this.pos += 1; return out; }
      if (c === "\n") this.fail();
      if (c !== "\\") { out += c; this.pos += 1; continue; }
      out += this.escape();
    }
  }

  private template(): string {
    this.pos += 1;
    let out = "";
    for (;;) {
      if (this.pos >= this.limit) this.fail();
      const c = this.src[this.pos]!;
      if (c === "`") { this.pos += 1; return out; }
      if (c === "$" && this.src[this.pos + 1] === "{") this.fail();
      if (c !== "\\") { out += c; this.pos += 1; continue; }
      out += this.escape();
    }
  }

  private escape(): string {
    const e = this.src[this.pos + 1];
    this.pos += 2;
    switch (e) {
      case "n": return "\n";
      case "t": return "\t";
      case "r": return "";
      case "b": case "f": case "v": case "0": return "";
      case "\n": return "";
      case "x": {
        const hex = this.src.slice(this.pos, this.pos + 2);
        if (!/^[0-9a-f]{2}$/i.test(hex)) this.fail();
        this.pos += 2;
        return String.fromCharCode(parseInt(hex, 16));
      }
      case "u": {
        if (this.src[this.pos] === "{") {
          const end = this.src.indexOf("}", this.pos);
          const hex = this.src.slice(this.pos + 1, end);
          if (end < 0 || !/^[0-9a-f]{1,6}$/i.test(hex)) this.fail();
          this.pos = end + 1;
          return String.fromCodePoint(parseInt(hex, 16));
        }
        const hex = this.src.slice(this.pos, this.pos + 4);
        if (!/^[0-9a-f]{4}$/i.test(hex)) this.fail();
        this.pos += 4;
        return String.fromCharCode(parseInt(hex, 16));
      }
      default: return e ?? "";
    }
  }
}

/** The literal starting at `start` and where it ends, or null when the source there is not one. */
export function parseLiteralAt(src: string, start: number): { value: Literal; end: number } | null {
  try {
    const parser = new LiteralParser(src, start);
    const value = parser.value();
    return { value, end: parser.pos };
  } catch {
    return null;
  }
}

/** A string a person would read: words with spaces, not code, an address or an encoded blob. */
function isProse(text: string): boolean {
  const s = text.trim();
  if (s.length < 12 || !/\s/.test(s) || /^(?:data:|https?:\/\/\S+$)/i.test(s)) return false;
  const letters = (s.match(/\p{L}/gu) ?? []).length;
  const code = (s.match(/[;{}<>=#]/g) ?? []).length;
  return letters / s.length >= 0.5 && code / s.length < 0.03;
}

function strings(value: Literal, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === "object") for (const item of Object.values(value)) strings(item, out);
  return out;
}

function proseOf(value: Literal): string[] {
  return strings(value).filter(isProse);
}

/** Data, not code: enough prose, and prose as a good share of its text. */
function isProseData(value: Literal): boolean {
  const all = strings(value);
  const prose = all.filter(isProse);
  const proseChars = prose.reduce((n, s) => n + s.length, 0);
  const allChars = all.reduce((n, s) => n + s.length, 0);
  return prose.length >= MIN_PROSE_STRINGS_PER_LITERAL && proseChars >= MIN_PROSE_CHARS_PER_LITERAL && proseChars >= allChars * 0.3;
}

const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Whether most of a literal's prose is already in the extracted text. */
function alreadyExtracted(value: Literal, extracted: string): boolean {
  const prose = proseOf(value);
  if (prose.length === 0) return true;
  const found = prose.filter((s) => extracted.includes(collapse(s).slice(0, 40))).length;
  return found >= prose.length * 0.6;
}

function cell(value: Literal): string {
  if (value === null) return "–";
  if (typeof value === "string") return collapse(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(cell).join(", ");
  return Object.entries(value).map(([key, item]) => `${key}: ${cell(item)}`).join("; ");
}

function isPrimitive(value: Literal): value is string | number | boolean | null {
  return value === null || typeof value !== "object";
}

/** Nothing a reader needs: no prose in it, and not a short list of values. */
function isNoise(value: Literal): boolean {
  return !isPrimitive(value) && proseOf(value).length === 0 && JSON.stringify(value).length > 300;
}

function render(value: Literal, depth: number): string[] {
  const indent = "  ".repeat(Math.max(0, depth));
  if (isPrimitive(value)) return [`${indent}${cell(value)}`];
  if (Array.isArray(value)) {
    const lines: string[] = [];
    for (const item of value) {
      if (isNoise(item)) continue;
      // A one-element row heads the rows after it: a group label.
      if (Array.isArray(item) && item.length === 1 && typeof item[0] === "string") {
        lines.push(`${indent}**${collapse(item[0])}**`);
      } else if (Array.isArray(item) && item.every(isPrimitive)) {
        lines.push(`${indent}- ${item.map(cell).join(" | ")}`);
      } else if (isPrimitive(item) || (!Array.isArray(item) && Object.values(item).every(isPrimitive))) {
        lines.push(`${indent}- ${cell(item)}`);
      } else {
        lines.push(`${indent}-`, ...render(item, depth + 1));
      }
    }
    return lines;
  }
  const lines: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (isNoise(item)) continue;
    // A short list of values stays on the key's line; a list of sentences gets a line each.
    if (isPrimitive(item) || (Array.isArray(item) && item.every(isPrimitive) && item.length <= 12 && cell(item).length <= 120)) {
      lines.push(`${indent}- ${key}: ${cell(item)}`);
    } else {
      lines.push(`${indent}- ${key}:`, ...render(item, depth + 1));
    }
  }
  return lines;
}

interface ScriptBlock {
  attrs: string;
  body: string;
}

function inlineScripts(html: string): ScriptBlock[] {
  const blocks: ScriptBlock[] = [];
  let total = 0;
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const attrs = m[1] ?? "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase();
    if (type && !/^(?:text\/javascript|application\/javascript|module|application\/(?:ld\+)?json)$/.test(type)) continue;
    const body = m[2] ?? "";
    total += body.length;
    if (total > MAX_SCRIPT_SOURCE_CHARS) break;
    blocks.push({ attrs, body });
  }
  return blocks;
}

interface FoundLiteral {
  name: string;
  value: Literal;
}

function literalsOf(block: ScriptBlock): FoundLiteral[] {
  const found: FoundLiteral[] = [];
  if (/\btype\s*=\s*["']?application\/(?:ld\+)?json/i.test(block.attrs)) {
    try {
      const value = JSON.parse(block.body) as Literal;
      const id = /\bid\s*=\s*["']?([^"'\s>]+)/i.exec(block.attrs)?.[1];
      found.push({ name: id ?? "json", value });
    } catch { /* not JSON after all */ }
    return found;
  }
  const src = block.body;
  // An assignment or a property whose value is an array or object literal: `name = [`, `a.b = {`,
  // `key: [`. The outer literal is taken whole when it parses, and the search goes on after it.
  const re = /(?:([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*=(?![=>])|([A-Za-z_$][\w$]*)\s*:)\s*(?=[[{])/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const start = m.index + m[0].length;
    const parsed = parseLiteralAt(src, start);
    if (!parsed) continue;
    found.push({ name: m[1] ?? m[2] ?? "data", value: parsed.value });
    re.lastIndex = parsed.end;
  }
  return found;
}

/** The ids the scripts look up: getElementById("x"), querySelector("#x …"). */
function idsTheScriptsFill(scripts: readonly ScriptBlock[]): Set<string> {
  const ids = new Set<string>();
  for (const { body } of scripts) {
    for (const m of body.matchAll(/getElementById\(\s*["'`]([\w-]+)["'`]\s*\)/g)) ids.add(m[1]!);
    for (const m of body.matchAll(/querySelector(?:All)?\(\s*["'`]#([\w-]+)/g)) ids.add(m[1]!);
  }
  return ids;
}

const stripTags = (html: string): string => collapse(html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&"));

/**
 * The sections the page fills in with scripts: elements the scripts look up that are empty in the
 * HTML, or hold an empty table body, each named by the heading nearest before it.
 */
function scriptFilledSections(html: string, scripts: readonly ScriptBlock[]): string[] {
  const names: string[] = [];
  for (const id of idsTheScriptsFill(scripts)) {
    const open = new RegExp(`<([a-z][a-z0-9]*)\\b[^>]*\\bid\\s*=\\s*["']${id}["'][^>]*>`, "i").exec(html);
    if (!open) continue;
    const tag = open[1]!.toLowerCase();
    const after = html.slice(open.index + open[0].length, open.index + open[0].length + 4000);
    const empty = new RegExp(`^\\s*</${tag}\\s*>`, "i").test(after);
    const emptyBody = tag === "table" && /<tbody\b[^>]*>\s*<\/tbody>/i.test(after.split(/<\/table>/i)[0] ?? "");
    if (!empty && !emptyBody) continue;
    const before = html.slice(Math.max(0, open.index - 4000), open.index);
    const headings = [...before.matchAll(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/gi)];
    const heading = headings.length > 0 ? stripTags(headings[headings.length - 1]![1]!) : "";
    const name = (heading || id).slice(0, 80);
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

export interface HtmlScriptData {
  /** The data literals the page's scripts carry, readable, under SCRIPT_DATA_HEADING; "" when none. */
  appendix: string;
  /** The sections the page fills in with scripts, by the heading nearest before each. */
  scriptFilledSections: string[];
}

/** What the page's scripts carry that `extractedText` does not. */
export function extractHtmlScriptData(html: string, extractedText: string): HtmlScriptData {
  const scripts = inlineScripts(html);
  const sections = scriptFilledSections(html, scripts);
  const extracted = collapse(extractedText);
  const parts: string[] = [];
  let length = 0;
  for (const block of scripts) {
    for (const literal of literalsOf(block)) {
      if (!isProseData(literal.value) || alreadyExtracted(literal.value, extracted)) continue;
      const lines = render(literal.value, 0);
      if (lines.length === 0) continue;
      const part = `### ${literal.name}\n\n${lines.join("\n")}`;
      if (length + part.length > MAX_APPENDIX_CHARS) {
        parts.push(`[… further script data left out: the appendix is held to ${MAX_APPENDIX_CHARS} characters]`);
        return { appendix: `${SCRIPT_DATA_HEADING}\n\n${parts.join("\n\n")}`, scriptFilledSections: sections };
      }
      parts.push(part);
      length += part.length;
    }
  }
  return { appendix: parts.length > 0 ? `${SCRIPT_DATA_HEADING}\n\n${parts.join("\n\n")}` : "", scriptFilledSections: sections };
}

export function isHtmlDocument(filename: string, contentType: string): boolean {
  return /^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType) || /\.x?html?$/i.test(filename);
}

/**
 * The extracted text of an HTML document with what its scripts carry: a note at the head naming the
 * sections the page fills in with scripts (and where their data is, or that it is missing), and the
 * data appended. Unchanged for a page whose scripts fill nothing and carry no data.
 */
export function withHtmlScriptData(html: string, extractedText: string): string {
  const { appendix, scriptFilledSections: sections } = extractHtmlScriptData(html, extractedText);
  if (!appendix && sections.length === 0) return extractedText;
  const named = sections.length > 0 ? ` (${sections.slice(0, 12).join("; ")})` : "";
  const note = sections.length > 0
    ? appendix
      ? `> Note: this page fills ${sections.length === 1 ? "one section" : `${sections.length} sections`} in with JavaScript${named}, so ${sections.length === 1 ? "it is" : "they are"} empty in its HTML. The data the page's scripts carry is appended at the end under "${SCRIPT_DATA_HEADING.replace(/^#+\s*/, "")}".`
      : `> Note: this page fills ${sections.length === 1 ? "one section" : `${sections.length} sections`} in with JavaScript${named}. ${sections.length === 1 ? "Its content" : "Their content"} could not be extracted and is NOT in this text: do not treat ${sections.length === 1 ? "it" : "them"} as empty.`
    : "";
  return [note, extractedText.trim(), appendix].filter(Boolean).join("\n\n");
}

/**
 * The extracted text of a document, with what its scripts carry when it is an HTML page
 * (withHtmlScriptData); any other document's text unchanged. Never throws: a page it cannot read
 * keeps the converter's text.
 */
export function withScriptDataIfHtml(bytes: Uint8Array, filename: string, contentType: string, extractedText: string): string {
  if (!isHtmlDocument(filename, contentType)) return extractedText;
  try {
    return withHtmlScriptData(new TextDecoder("utf-8").decode(bytes), extractedText);
  } catch {
    return extractedText;
  }
}
