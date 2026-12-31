/**
 * Tool result shaping utilities.
 *
 * Enforces a hard upper limit on the raw character count of individual tool results
 * fed into sub-agent context windows.  Without this cap, a single large browser
 * navigation (e.g. 900 KB Wikipedia page) can exhaust the context budget and cause
 * subsequent tool calls to be dropped or truncated by the LLM provider.
 *
 * The truncation strategy keeps the first 70 % and last 20 % of the content so that
 * both the introductory context and any trailing summary / footer are preserved.
 */

import { LINK_SECTION_RE } from "./page-links.js";

/** Maximum characters allowed per single tool result before truncation kicks in. */
export const MAX_TOOL_RESULT_CHARS = 32_768;

/**
 * Truncates a tool result to at most MAX_TOOL_RESULT_CHARS characters.
 *
 * If no truncation is needed the original string is returned unchanged.
 * Otherwise a head (70 %) + tail (20 %) slice is returned with a clear
 * truncation notice in between that includes the original size.
 */
export function truncateToolResult(content: string, toolName: string): string {
  if (content.length <= MAX_TOOL_RESULT_CHARS) return content;

  const headSize = Math.floor(MAX_TOOL_RESULT_CHARS * 0.7);
  const tailSize = Math.floor(MAX_TOOL_RESULT_CHARS * 0.2);
  const head = content.slice(0, headSize);
  const tail = content.slice(content.length - tailSize);

  return (
    `${head}\n\n` +
    `[${toolName} output truncated: original ${content.length} chars, ` +
    `showing first ${head.length} + last ${tail.length} chars. ` +
    `Use more targeted queries or page-specific anchors to access omitted sections.]\n\n` +
    `${tail}`
  );
}

/**
 * What the model reads of a call that failed: the tool's error, and under it what the tool had to show besides.
 *
 * The error alone was handed on, while some sixty places put the useful half into `output`. A red test run said
 * "Output below." and nothing followed, a command over SSH "Check output for details.": an agent that could not see
 * "Permission denied" tried the same thing in three to six other ways, each with an approval of its own, and now and
 * then told the person that the server could not be reached (live models, 2026-12-31).
 */
export function failedCallText(result: { output?: string; error?: string }): string {
  const error = result.error?.trim() ?? "";
  const shown = result.output?.trim() ?? "";
  if (!error) return shown || "Error: unknown";
  // By whole lines: the 0 that grep counted also stands in "exit code 1 on 'PC-2020'".
  if (!shown || `\n${error}\n`.includes(`\n${shown}\n`)) return `Error: ${error}`;
  if (shown.includes(error)) return `Error: ${shown}`;
  // Node ends the error of a command with all the command wrote to stderr, and so does its output.
  const said = error.split("\n");
  const printed = shown.split("\n");
  let same = 0;
  while (same < printed.length && said.at(-1 - same) === printed.at(-1 - same)) same += 1;
  return `Error: ${said.slice(0, said.length - same).join("\n")}\n${shown}`;
}

/**
 * ARIA landmarks of page chrome: the site header, menus, a sidebar, the footer. Roles the browser
 * assigns from the markup (<header>, <nav>, <aside>, <footer>), the same on a page in any language.
 */
const CHROME_LANDMARKS = new Set(["banner", "navigation", "complementary", "contentinfo"]);

/** A node line of Playwright's yaml snapshot: role, "name", [attributes], and an inline value. */
const SNAPSHOT_NODE_RE = /^([a-z][\w-]*)(?:\s+"((?:[^"\\]|\\.)*)")?((?:\s+\[[^\]]*\])*)\s*(?::\s*(.*))?$/;

function unquoteYamlScalar(text: string): string {
  const value = text.trim();
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (value.length >= 2 && value.startsWith("\"") && value.endsWith("\"")) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      // not JSON-quoted: kept as written
    }
  }
  return value;
}

/** Icon-font glyphs (private use) and invisible format characters, which carry no text. */
function visibleText(text: string): string {
  return text.replace(/[\p{Co}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim();
}

/** truncateToolResult's notice, on its own line where it cut a snapshot in two. */
const CUT_NOTICE_LINE_RE = /^\[[\w-]+ output truncated: original \d+ chars, showing first \d+ \+ last \d+ chars\.[^\n]*\]$/;

function snapshotPieces(yaml: string, skipChrome: boolean): string[] {
  const pieces: string[] = [];
  let skipBelow = -1;
  for (const rawLine of yaml.split("\n")) {
    // Kept in the page's text: without it, a page cut in the middle reads as a whole one. What
    // follows it is another part of the tree, so a landmark skipped above it ends here.
    if (CUT_NOTICE_LINE_RE.test(rawLine.trim())) {
      pieces.push(rawLine.trim());
      skipBelow = -1;
      continue;
    }
    const dash = rawLine.indexOf("- ");
    if (dash < 0 || rawLine.slice(0, dash).trim() !== "") continue;
    const indent = dash;
    if (skipBelow >= 0) {
      if (indent > skipBelow) continue;
      skipBelow = -1;
    }
    const content = unquoteYamlScalar(rawLine.slice(dash + 2));
    if (content.startsWith("/url:")) continue;
    const node = SNAPSHOT_NODE_RE.exec(content);
    if (!node) continue;
    const role = node[1]!;
    if (skipChrome && CHROME_LANDMARKS.has(role)) {
      skipBelow = indent;
      continue;
    }
    const name = node[2] !== undefined ? visibleText(node[2].replace(/\\(.)/g, "$1")) : "";
    const value = node[4] !== undefined ? visibleText(unquoteYamlScalar(node[4])) : "";
    for (const piece of [name, value !== name ? value : ""]) {
      if (piece && pieces[pieces.length - 1] !== piece) pieces.push(piece);
    }
  }
  return pieces;
}

/**
 * The text a Playwright accessibility snapshot (its yaml tree) shows: each node's name and value
 * on a line, without the [ref=…] and [cursor=…] markers and link targets the browser needs and a
 * reader does not, and without the page's chrome landmarks (banner, navigation, complementary,
 * contentinfo) — unless leaving them out would leave almost nothing, as on a page that puts all of
 * itself inside one of them.
 *
 * Harness lab 2026-12-14: extractKeyFacts dropped the whole snapshot of Playwright MCP 1.61 as
 * "navigation scaffolding", and the snapshot is all of the page's text. Every browser_navigate of a
 * shop page was stored as a shared finding reading "- Console: 1 errors, 0 warnings"; a run that
 * reached its deadline wrote its answer from eight of those and told the user the page could not
 * be fetched, with all three pages read.
 */
export function readableSnapshotText(yaml: string): string {
  const main = snapshotPieces(yaml, true).join("\n");
  if (main.length >= 200) return main;
  const all = snapshotPieces(yaml, false).join("\n");
  return all.length > main.length ? all : main;
}

/** A Playwright MCP answer's yaml snapshot section: "### Snapshot" over a ```yaml block. */
const SNAPSHOT_SECTION_RE = /#{1,4}[ \t]*Snapshot[ \t]*\n```(?:ya?ml)?[ \t]*\n([\s\S]*?)```/g;

/**
 * A Playwright MCP answer: its "### Ran Playwright code" header, its "### Page" header over the
 * page's URL, or its "### Snapshot" over a yaml tree.
 */
const BROWSER_ANSWER_RE = /^#{1,4}[ \t]*(?:Ran Playwright code[ \t]*$|Page[ \t]*\n-[ \t]+Page URL:|Snapshot[ \t]*\n```ya?ml)/m;

/**
 * A browser answer as a reader takes it: the snapshot's text in place of its yaml tree, and without
 * what the browser reports about its own run — the console count on the page's header lines and the
 * "### Events" section pointing at its log files, which change with every visit, so two visits of
 * one page read the same. Any other text comes back unchanged: a fetched page's own "### Events"
 * list is the page's text.
 */
export function readableBrowserAnswer(text: string): string {
  if (!BROWSER_ANSWER_RE.test(text)) return text;
  return text
    .replace(SNAPSHOT_SECTION_RE, (_whole, yaml: string) => `${readableSnapshotText(yaml)}\n`)
    .replace(/^-[ \t]+Console:[ \t]*\d+[ \t]+errors?,[ \t]*\d+[ \t]+warnings?[ \t]*$\n?/gm, "")
    .replace(/^#{1,4}[ \t]*Events[ \t]*\n(?:-[^\n]*(?:\n|$))*/gm, "");
}

/**
 * Extracts key factual content from a raw tool result for shared-facts storage.
 *
 * Unlike a simple head-truncation, this strips boilerplate headers, bare URL
 * lines, and navigation metadata, then extracts title + snippet per result block
 * for structured tools (web_search). This preserves breadth across all results
 * rather than discarding everything past the first N characters.
 *
 * The output is suitable for storing as a shared finding — compact, information-
 * dense, and free of redundant wrapper text that inflates the evidence byte count
 * without adding knowledge.
 */
export function extractKeyFacts(text: string, toolName: string, maxChars = 600): string {
  // Strip known boilerplate common across tool result types. A browser answer's snapshot becomes
  // the page's text first (readableBrowserAnswer); the old "### Page state" shape below is dropped.
  const cleaned = readableBrowserAnswer(text)
    // StarlingAI's own injected agent hint — appended to sub-agent web tool output
    // (web.ts shareSuffix). It is our text, never a fact; it must never be stored as a
    // shared finding or echoed back to the user (audit 65f46046: it surfaced verbatim
    // inside the shared-facts recovery dump: "…💡 If this content is useful for your
    // task, call share_finding now…").
    .replace(/💡?\s*If this content is useful for your task,?\s*call share_finding now[\s\S]*?(?:runs out\.?|$)/gi, "")
    // Web search header line
    .replace(/\*\*Web Search Results for:\*\*[^\n]*\n?/g, "")
    // Web fetch / browser content header
    .replace(/\*\*Content from:\*\*[^\n]*\n?/g, "")
    // web_fetch's list of the page's links: navigation for the agent that fetched it, never a
    // fact for its siblings (the same reason the /url and bare-URL lines go below).
    .replace(LINK_SECTION_RE, "")
    // Full "### Page state" section including the YAML accessibility tree.
    // The snapshot is a DOM ref tree ([ref=eN], [cursor=pointer], etc.) —
    // pure navigation scaffolding with no synthesis value. Strip everything
    // from the section header through the closing backtick of the yaml block.
    .replace(/#{1,4}\s*Page state[\s\S]*?(?=\n#{1,4}\s|\n\n[A-Z#]|$)/m, "")
    // Also catch inline Page Snapshot yaml blocks not preceded by the header
    .replace(/-\s+Page Snapshot:\s*`yaml[\s\S]*?`/g, "")
    // Playwright MCP 1.61 shape: "### Snapshot" with a link to the tree's file (the tree itself
    // became text above), the "### Ran Playwright code" block, and a bare "### Page" header over
    // the URL/title lines.
    .replace(/#{1,4}[ \t]*Snapshot[ \t]*\n```[\s\S]*?```/g, "")
    .replace(/#{1,4}[ \t]*Snapshot[ \t]*\n-[ \t]*\[Snapshot\]\([^)\n]*\)[^\n]*/g, "")
    .replace(/#{1,4}[ \t]*Ran Playwright code[ \t]*\n```[\s\S]*?```/g, "")
    .replace(/^#{1,4}[ \t]*Page[ \t]*$\n?/gm, "")
    // Individual page-state metadata lines
    .replace(/^-\s+Page (?:URL|Title|Status|State|Snapshot):[^\n]*\n?/gm, "")
    // YAML accessibility tree lines (the DOM ref noise from browser_snapshot fallback)
    // Pattern: lines with [ref=eN] or [cursor=...] markers
    .replace(/^[^\n]*\[ref=e\d+\][^\n]*\n?/gm, "")
    .replace(/^[^\n]*\[cursor=[^\]]+\][^\n]*\n?/gm, "")
    // "/url:" entries in the accessibility tree
    .replace(/^\s*-\s*\/url:\s*\S+\s*\n?/gm, "")
    // Bare URL lines that carry no surrounding text
    .replace(/^\s*https?:\/\/\S+\s*$/gm, "")
    // Backend annotation like "(via searxng)"
    .replace(/\(via [\w-]+\)/g, "")
    // Markdown horizontal rules
    .replace(/^---+\s*$/gm, "")
    // Collapse excess blank lines
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (cleaned.length <= maxChars) return cleaned;

  // For web_search: extract one title + first snippet line per result block.
  // Splitting on bold title markers preserves per-result breadth instead of
  // front-truncating and losing everything after the first result.
  if (toolName === "web_search") {
    const segments: string[] = [];
    let total = 0;
    const parts = cleaned.split(/(?=^\*\*[^*\n]+\*\*)/m);
    for (const part of parts) {
      if (total >= maxChars) break;
      const trimmedPart = part.trim();
      if (!trimmedPart) continue;
      const lines = trimmedPart.split("\n").filter(l => l.trim());
      const titleLine = lines[0] ?? "";
      // First non-URL line after the title is the snippet
      const snippetLine = lines.slice(1).find(l => l.trim() && !/^\s*https?:\/\//.test(l)) ?? "";
      const excerpt = snippetLine
        ? `${titleLine}\n${snippetLine.slice(0, 220)}`
        : titleLine.slice(0, 220);
      const remaining = maxChars - total;
      segments.push(excerpt.slice(0, remaining));
      total += Math.min(excerpt.length, remaining) + 1;
    }
    if (segments.length > 0) return segments.join("\n\n").trim();
  }

  // Generic fallback: trim at a word boundary to avoid cutting mid-sentence.
  const cutoff = cleaned.lastIndexOf(" ", maxChars);
  return cleaned.slice(0, cutoff > maxChars * 0.8 ? cutoff : maxChars).trim();
}

/**
 * Strip editorial "notes" the distiller (a weak local model) adds in its OWN
 * voice when it tries to reconcile or second-guess the evidence. A shared
 * finding must be source facts only; these notes are never facts, and on a weak
 * model they come out confused or outright wrong:
 *
 *   "Manufacturer: Infineon Technologies AG (Note: Search results incorrectly
 *    attribute the IM73A135V01 to Infineon; the component is manufactured by
 *    STMicroelectronics)"
 *
 * — which is backwards (the part IS Infineon) and self-contradictory. The model
 * was led there by its own wrong search ("STMicroelectronics IM73A135V01") and
 * then "fixed" the conflict with a false parenthetical. A prompt rule alone
 * doesn't reliably stop this on a 35B, so we deterministically remove the note
 * span. Topic-agnostic: keyed only on the note marker, never on any domain
 * vocabulary, so a real spec like "73 dB(A)" or "(typ.)" is untouched.
 *
 * Removes:
 *   - parenthetical/bracketed notes that OPEN with a note marker —
 *     "(Note: …)", "[Hinweis: …]", "(NB: …)", "(Anmerkung: …)", "(Correction: …)";
 *   - a standalone line that opens with a note marker.
 * When sources genuinely disagree the agent must report each source's value with
 * its URL (the source-sensitive discipline), not a reconciling note.
 */
const EDITORIAL_NOTE_MARKERS = "Note|Notiz|Hinweis|Anmerkung|Anm\\.?|NB|N\\.B\\.|Correction|Korrektur|Editor'?s? note|Caveat";
const PARENTHETICAL_NOTE_RE = new RegExp(`\\s*[([]\\s*(?:${EDITORIAL_NOTE_MARKERS})\\s*[:.\\-][^)\\]]*[)\\]]`, "gi");
const STANDALONE_NOTE_LINE_RE = new RegExp(`(?:^|\\n)[ \\t>*-]*(?:${EDITORIAL_NOTE_MARKERS})\\s*[:][^\\n]*`, "gi");

export function stripEditorialNotes(text: string): string {
  if (!text) return text;
  return text
    .replace(PARENTHETICAL_NOTE_RE, "")
    .replace(STANDALONE_NOTE_LINE_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Universal web page-furniture words. A finding dominated by these is the
 * navigation / login / cookie chrome a fetch dragged in, not a real fact.
 * Deliberately topic-agnostic — no domain or product terms (those would
 * overfit one site / one example request). */
const NAV_CHROME_WORDS = new Set<string>([
  "login", "log", "register", "signin", "sign", "signup", "logout", "account",
  "menu", "dashboard", "cookie", "cookies", "accept", "consent", "privacy",
  "newsletter", "subscribe", "skip", "breadcrumb", "settings", "notifications",
  "bookmarks", "navigation", "footer", "header", "sitemap", "copyright",
  "search", "home", "language",
]);

/**
 * Quality gate for auto-shared findings: returns true when an extracted value
 * carries no synthesis value and must NOT be written to shared facts.
 *
 * Catches the noise that has polluted shared facts: raw PDF/binary bytes, bare
 * HTTP-probe header dumps with no prose, navigation/login boilerplate, and
 * symbol/number-only blobs. Structural signals only — no topic keywords — so it
 * generalizes across sites and requests instead of fixing one example.
 *
 * Run AFTER extractKeyFacts so the boilerplate stripping has already had its
 * chance; this rejects what survives that and is still not a real finding.
 */
export function extractedFindingIsLowValue(value: string): boolean {
  const v = value.trim();
  if (!v) return true;

  // Raw PDF / binary bytes — never a readable finding.
  if (/%PDF-\d/i.test(v)) return true;
  if (/\bendobj\b|\bendstream\b|\/FlateDecode\b|\/MediaBox\b|\/Linearized\b/i.test(v)) return true;
  if (/(?:\b0{6,}\b[^\n]*){3,}/.test(v)) return true; // PDF xref offset tables

  // Bare HTTP/probe header dump: status line + headers, with no actual sentence.
  if (/\b\d{3}\s+(?:OK|Not Found|Found|Moved|Forbidden|No Content)\b/i.test(v)
    && /\b(?:content-type|last-modified|content-length|final):/i.test(v)
    && !/[.!?]\s/.test(v)) return true;

  // Readable-word density. Match alphabetic tokens (len >= 2) so terse spec
  // findings ("SNR 73 dB AOP 124 analog output") survive, but pure byte/number
  // dumps (< 3 real words) are rejected.
  const realWords = v.match(/[\p{L}][\p{L}'-]+/gu) ?? [];
  if (realWords.length < 3) return true;

  // Navigation / login / cookie chrome. Only meaningful once there are enough
  // words for the ratio to be stable; a high fraction of page-furniture words
  // means the crawler captured the menu/footer, not a finding. Real prose never
  // approaches 45% chrome words, so this won't drop substantive content.
  if (realWords.length >= 10) {
    const navHits = realWords.filter((w) => NAV_CHROME_WORDS.has(w.toLowerCase())).length;
    if (navHits / realWords.length >= 0.45) return true;
  }

  return false;
}
