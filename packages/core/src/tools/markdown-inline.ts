/**
 * Inline Markdown in a line of text, as runs of formatting.
 *
 * Models write the text of a document in Markdown: `**Datum**` for a bold header cell, `*nicht*`
 * for emphasis, `` `npm test` `` for a command, `[Leitfaden](https://…)` for a link. generate_docx
 * wrote that text verbatim, so the Word document showed the asterisks (lab, 2026-12-07: a table
 * header read `| **Datum** | **Thema** | **Dauer** |`). Here a line is split into runs that carry
 * the formatting instead.
 *
 * Recognized: `***both***`, `**bold**` / `__bold__`, `*italic*` / `_italic_`, `` `code` ``,
 * `[text](http… or mailto:…)`, and a backslash before a marker for the marker itself. As in
 * Markdown, emphasis does not open or close next to a space, and `_` inside a word (`snake_case`)
 * is a letter; an unclosed marker stays text.
 */

export interface InlineRun {
  text: string;
  bold?: boolean;
  italics?: boolean;
  code?: boolean;
  /** The link target, when the run is a link's text. */
  link?: string;
}

const ESCAPABLE = "\\`*_[]()#+-.!|";

interface Style { bold?: boolean; italics?: boolean }

/** Where the closing `marker` of a span opened at `from` is, or -1. */
function closingMarker(text: string, marker: string, from: number): number {
  const underscore = marker.startsWith("_");
  for (let at = text.indexOf(marker, from); at >= 0; at = text.indexOf(marker, at + 1)) {
    if (at === from) continue; // empty span
    if (text[at - 1] === "\\") continue;
    if (/\s/.test(text[at - 1] ?? "")) continue; // a closer does not follow a space
    if (underscore && /[\p{L}\p{N}]/u.test(text[at + marker.length] ?? "")) continue; // `_` inside a word
    // Part of a longer run of the same marker: `*` does not close on a star of `**b**`.
    if (text[at - 1] === marker[0] || text[at + marker.length] === marker[0]) continue;
    return at;
  }
  return -1;
}

function parse(text: string, style: Style, out: InlineRun[]): void {
  let plain = "";
  const flush = () => {
    if (plain) out.push({ text: plain, ...style });
    plain = "";
  };
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (char === "\\" && i + 1 < text.length && ESCAPABLE.includes(text[i + 1]!)) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (char === "`") {
      const close = text.indexOf("`", i + 1);
      if (close > i + 1) {
        flush();
        out.push({ text: text.slice(i + 1, close), ...style, code: true });
        i = close + 1;
        continue;
      }
    }
    if (char === "[") {
      const link = /^\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/.exec(text.slice(i));
      if (link) {
        flush();
        const runs: InlineRun[] = [];
        parse(link[1]!, style, runs);
        for (const run of runs) out.push({ ...run, link: link[2]! });
        i += link[0].length;
        continue;
      }
    }
    if (char === "*" || char === "_") {
      const run = /^(\*{1,3}|_{1,3})/.exec(text.slice(i))![1]!;
      const before = text[i - 1] ?? "";
      const after = text[i + run.length] ?? "";
      const opens = after !== "" && !/\s/.test(after) && !(char === "_" && /[\p{L}\p{N}]/u.test(before));
      if (opens) {
        const close = closingMarker(text, run, i + run.length);
        if (close > 0) {
          flush();
          const inner = text.slice(i + run.length, close);
          const next: Style = { ...style };
          if (run.length >= 2) next.bold = true;
          if (run.length !== 2) next.italics = true;
          parse(inner, next, out);
          i = close + run.length;
          continue;
        }
      }
      plain += run;
      i += run.length;
      continue;
    }
    plain += char;
    i++;
  }
  flush();
}

/** The runs of `text`, its inline Markdown read as formatting. */
export function inlineMarkdownRuns(text: string): InlineRun[] {
  const runs: InlineRun[] = [];
  parse(text, {}, runs);
  return runs;
}

/** `text` without its inline Markdown: what a reader sees, for summaries and headings. */
export function inlineMarkdownPlain(text: string): string {
  return inlineMarkdownRuns(text).map((run) => run.text).join("");
}
