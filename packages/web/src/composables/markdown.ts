/**
 * Markdown for chat messages: marked with the chat's code and image renderers, highlight.js with
 * the languages chat sees, and a cache of finished messages' HTML.
 *
 * All of it is set up ONCE, here, at module load. It used to sit at the top of MessageBubble's
 * `<script setup>`, which runs per bubble: every mount added another layer of renderer overrides
 * to marked's global instance (marked stacks them, so an image walked one layer per bubble ever
 * mounted, each holding that bubble's setup scope alive), re-registered every language, and gave
 * each bubble a cache of its own that died with it — so the cache never served a remount, which
 * is the only case it was for.
 *
 * The overrides stay on marked's global instance on purpose: the other pages that parse markdown
 * (session transcripts, the swarm panel) have always rendered with them once a chat was open.
 */
import { marked, type Tokens } from "marked";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { cleanDrawing, cleanMarkup } from "./cleanMarkup";
import { renderInlineImage } from "./inlineImages";

// ── highlight.js: register only the languages we expect to see in chat to keep
// the bundle small. Aliases (sh, ts, js, html, etc.) come from the language
// modules themselves. Unknown languages fall through to plaintext.
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("css", css);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("plaintext", plaintext);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("shell", shell);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function highlightCode(code: string, lang: string): string {
  const trimmed = (lang ?? "").trim().toLowerCase();
  if (trimmed && hljs.getLanguage(trimmed)) {
    try {
      return hljs.highlight(code, { language: trimmed, ignoreIllegals: true }).value;
    } catch {
      // fall through to escapeHtml below
    }
  }
  return code
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** The `<svg>` that begins where `src` does, up to its own end: another one may stand inside it. Nothing as long as that is not written. */
function svgAt(src: string): string | undefined {
  if (!/^<svg[\s>]/i.test(src)) return undefined;
  let open = 0;
  for (const tag of src.matchAll(/<(\/?)svg(?=[\s/>])[^>]*?(\/?)>/gi)) {
    open += tag[1] ? -1 : tag[2] ? 0 : 1;
    if (open === 0) return src.slice(0, tag.index + tag[0].length);
  }
  return undefined;
}

/** The same, when it is a drawing. A sentence that names a few tags of the format is none: it has nothing to draw, without a single attribute. */
function drawingAt(src: string): string | undefined {
  const svg = svgAt(src);
  return svg !== undefined && /<[a-z]/i.test(svg.slice(1)) && /<[a-z][^<>]*=/i.test(svg) ? svg : undefined;
}

/** What a drawing takes for "the colour of the text around it" inside an image, which has no text around it. */
const INK = { screen: ' color="#e2e8f0"', paper: ' color="#111111"' };

/**
 * A drawing as the page can show it. One that brings a `<style>` becomes an image, where that counts for the drawing alone. As an
 * attribute the colour gives way to every other one the drawing sets.
 */
function drawn(svg: string): string | null {
  const drawing = cleanDrawing(svg);
  if (!drawing?.querySelector("style")) return drawing?.outerHTML ?? null;
  const markup = new XMLSerializer().serializeToString(drawing);
  return `<img alt="SVG preview" src="data:image/svg+xml,${encodeURIComponent(drawing.hasAttribute("color") ? markup : markup.replace("<svg", `<svg${INK.screen}`))}">`;
}

/** Markup for a page to print, which is black on white. */
export const onPaper = (html: string): string => html.replaceAll(encodeURIComponent(INK.screen), encodeURIComponent(INK.paper));

function renderSvgPreviewBlock(code: string, lang: string): string | null {
  const normalizedLang = (lang ?? "").trim().toLowerCase();
  if (normalizedLang && !["svg", "xml", "html"].includes(normalizedLang)) {
    return null;
  }
  const svg = drawingAt(code.slice(Math.max(0, code.search(/<svg[\s>]/i))));
  return svg === undefined ? null : drawn(svg);
}

/**
 * Tags whose content no browser shows as text, and those of a drawing, which outside of one go with all they hold (cleanMarkup.ts).
 * Where an answer only names one, in a sentence or a list, all that follows would be its content, and gone. So these are the text
 * they are; the last kind unless it is closed again. With their attributes too: what is left open takes the rest away. Only an
 * `<svg>` that has some may be a drawing that is not finished yet, and an `<image>` with a `src` is the picture browsers show for it.
 */
const DRAWS = "animate[a-z]*|annotation-xml|circle|clippath|defs|desc|ellipse|fe[a-z]+|filter|foreignobject|g|[a-z]*glyph[a-z]*|[hv]kern|image|line|(?:linear|radial)gradient|marker|mask|metadata|m(?:[inos]|text)|m?path|pattern|poly(?:gon|line)|rect|set|stop|switch|symbol|text(?:path)?|tref|tspan|use|view";
const HIDES = new RegExp(String.raw`^ {0,3}<\/?(?:(?:title|textarea|style|xmp|iframe|noembed|noframes|noscript|script|plaintext|select|template|datalist|math)\b|svg\s*\/?>|(?!image\s[^<>]*\bsrc\s*=)(?:${DRAWS})(?=[\s/>]))`, "i");
const HIDES_OPEN = /^ {0,3}<(audio|video|canvas|dialog|meter|progress|rp)\b(?!(?:(?!<\1\b)[^])*<\/\1)/i;
const isNamed = (src: string): boolean => HIDES.test(src) || HIDES_OPEN.test(src);

/** Whether a block of markup leaves one of them open, outside of a drawing: the next empty line ends the block, but not that, and nothing below would be seen. */
function hidesTheRest(markup: string): boolean {
  const open: string[] = [];
  for (const [, end, name] of markup.matchAll(/<(\/?)([a-z][\w:-]*)[^<>]*>/gi)) {
    const tag = name!.toLowerCase();
    if (!end) open.push(tag);
    else if (open.includes(tag)) open.length = open.lastIndexOf(tag);
  }
  return open.slice(0, open.includes("svg") ? open.indexOf("svg") : undefined).some((tag) => HIDES.test(`<${tag}>`));
}

/** Where the next empty line begins, or the end. */
const emptyLineIn = (src: string): number => /\n[^\S\n]*(?:\n|$)/.exec(src)?.index ?? src.length;

/** The blocks this renderer makes, told from those an answer brings as markup: an answer cannot know it. */
export const OWN_BLOCK = `data-own="${Math.random().toString(36).slice(2)}"`;

// Every <pre><code> in the chat gets a header bar with an optional language label and a copy
// button. The button has data-copy-code so a single click handler around the markup
// (composables/answerClicks.ts) can find the matching <code> and copy its text.
marked.use({
  extensions: [
    {
      // A drawing without a fence, whole: neither its empty lines nor what looks like Markdown in it takes it apart.
      name: "drawing",
      level: "block",
      start(src: string) { const at = src.search(/\n<svg[\s>]/i); return at < 0 ? undefined : at + 1; },
      tokenizer(src: string) { const raw = drawingAt(src); return raw !== undefined && /^[^\S\n]*(?:\n|$)/.test(src.slice(raw.length)) ? { type: "drawing", raw } : undefined; },
      renderer: ({ raw }) => drawn(raw) ?? "",
    },
    {
      name: "drawingInText",
      level: "inline",
      start(src: string) { const at = src.search(/<svg[\s>]/i); return at < 0 ? undefined : at; },
      tokenizer(src: string) { const raw = drawingAt(src); return raw === undefined ? undefined : { type: "drawingInText", raw }; },
      renderer: ({ raw }) => drawn(raw) ?? "",
    },
  ],
  tokenizer: {
    // A block of markup ends at an empty line, but not at one of the drawings that stand in it: centred, for example, or in a link.
    html(src) {
      const named = isNamed(src);
      const ends = emptyLineIn(src);
      // Not in a comment or a `<pre>`: those end at their own end.
      const endsThere = /^ {0,3}<\/?(?!pre\b)[a-z]/i.test(src);
      const first = endsThere ? src.slice(0, ends).search(/<svg[\s>]/i) : -1;
      // A line that only begins with a tag is a sentence: what stands below it, a block of code for example, is not part of it, nor what it names in backticks.
      const isBlock = first >= 0 && !(named && first > 3) && (this.rules.block.html.test(src) || !/[\n`]/.test(src.slice(0, first)));
      let end = ends;
      let text = "";
      let done = 0;
      for (let at = isBlock ? first : -1; at >= 0;) {
        const drawing = drawingAt(src.slice(done + at));
        if (drawing === undefined) break;
        text += src.slice(done, done + at) + (drawn(drawing) ?? "");
        done += at + drawing.length;
        end = done + emptyLineIn(src.slice(done));
        at = src.slice(done, end).search(/<svg[\s>]/i);
      }
      if (end === ends) return named || (endsThere && hidesTheRest(src.slice(0, ends))) ? undefined : false;
      if (hidesTheRest(src.slice(done, end))) end = done;
      return { type: "html", block: true, raw: src.slice(0, end), pre: false, text: text + src.slice(done, end) };
    },
    // Asked at the blank before the tag as well, after bold text for example.
    tag: (src) => (src.startsWith("<") && isNamed(src) ? { type: "html", raw: "<", text: "&lt;", block: false, inLink: false, inRawBlock: false } : false),
  },
  renderer: {
    code({ text, lang }: Tokens.Code): string {
      const language = (lang ?? "").trim();
      if (language === "mermaid") {
        // Leave mermaid blocks untouched so the existing inline mermaid
        // renderer / artifact preview can handle them downstream.
        return `<pre><code class="language-mermaid">${escapeHtml(text)}</code></pre>`;
      }
      const highlighted = highlightCode(text, language);
      const svgPreview = renderSvgPreviewBlock(text, language);
      const langLabel = language
        ? `<span class="code-block__lang">${escapeHtml(language)}</span>`
        : "<span class=\"code-block__lang code-block__lang--unknown\">code</span>";
      const actions = svgPreview
        ? `<div class="code-block__actions">
    <div class="code-block__toggle-group" role="tablist" aria-label="SVG block display mode">
      <button class="code-block__toggle code-block__toggle--active" data-svg-mode-button="preview" type="button" aria-pressed="true">Preview</button>
      <button class="code-block__toggle" data-svg-mode-button="code" type="button" aria-pressed="false">Code</button>
    </div>
    <button class="code-block__copy" data-copy-code="1" type="button" aria-label="Copy code to clipboard">Copy</button>
  </div>`
        : `<button class="code-block__copy" data-copy-code="1" type="button" aria-label="Copy code to clipboard">Copy</button>`;
      return `<div class="code-block${svgPreview ? " code-block--svg" : ""}" ${OWN_BLOCK}${svgPreview ? ' data-svg-mode="preview"' : ""}>
  <div class="code-block__header">
    ${langLabel}
    ${actions}
  </div>
  ${svgPreview ? `<div class="code-block__svg-preview" data-svg-panel="preview" aria-label="SVG preview">${svgPreview}</div>` : ""}
  <pre${svgPreview ? ' data-svg-panel="code"' : ""}><code class="language-${escapeHtml(language || "plaintext")} hljs">${highlighted}</code></pre>
</div>`;
    },
    // Nobody sees a comment. Beside a tag that is text it makes the sanitizer throw the whole paragraph away, and one that an empty line cuts off would take all the rest with it.
    html: ({ text }: Tokens.HTML | Tokens.Tag): string => text.replace(/<!--[^]*?(?:-->|$)/g, ""),
    // An inline image of a workspace file becomes a short reference: as a relative URL it only
    // ever reached the SPA's index.html, and the attachment card shows the picture itself.
    // Remote and data: images fall through to marked's own renderer (see inlineImages).
    image({ href, text }: Tokens.Image): string | false {
      return renderInlineImage({ href, text });
    },
  },
});

/** How many quotes and lists stand in one another where most do. */
function deepest(html: string): number {
  let depth = 0;
  let most = 0;
  for (const [, ends] of html.matchAll(/<(\/?)(?:ul|ol|blockquote)\b/gi)) {
    depth = ends ? Math.max(0, depth - 1) : depth + 1;
    most = Math.max(most, depth);
  }
  return most;
}

/**
 * Quotes or lists dozens of times in one another, by a model that repeats itself. From some 100 on a browser's layout can give up
 * on them, and the tab with it; from some 2,000 on the parser does. Such an answer is shown as the text it is.
 */
export function unlessTooDeep(raw: string, parse: (raw: string) => string): string {
  try {
    const html = parse(raw);
    if (deepest(html) <= 50) return html;
  } catch { /* too deep for the parser itself */ }
  return escapeHtml(raw).replaceAll("\n", "<br>");
}

// breaks=true: single \n in source becomes <br> so multi-line user messages
//   don't get collapsed into one wrapped paragraph by CommonMark rules.
// gfm=true:    GitHub-flavored extras (tables, autolinks, ~~strikethrough~~)
//   that match the conventions assistant messages already use.
export function renderMarkdown(raw: string, breaks = true): string {
  return cleanMarkup(unlessTooDeep(raw, () => marked.parse(raw, { async: false, breaks, gfm: true }) as string));
}

/**
 * Stabilize a stream-in-progress so marked doesn't render half-open structures
 * as ugly artifacts that then snap into place when the closer arrives.
 *  - Unclosed fenced code block: append a closing ``` so the partial code is
 *    still rendered as a code block (with the right language class) instead of
 *    cascading into the rest of the message as paragraph text.
 *  - Drawing without a fence: an empty line would end it as long as its own end is not
 *    written, and show the rest of it as the code it is.
 *  - Half-typed inline code (``foo``) is a non-issue — a single ` rolls back
 *    to a literal backtick at render time.
 */
function stabilizePartialMarkdown(raw: string): string {
  const fenceCount = (raw.match(/^(```+)/gm) ?? []).length;
  if (fenceCount % 2 === 1) {
    const trailing = raw.endsWith("\n") ? "" : "\n";
    return `${raw}${trailing}\`\`\``;
  }
  const afterCode = raw.lastIndexOf("\n```") + 1;
  for (const { index } of raw.slice(afterCode).matchAll(/^ {0,3}(?=<svg\s)/gim)) {
    const at = afterCode + index;
    if (svgAt(raw.slice(at).trimStart()) === undefined) return raw.slice(0, at) + raw.slice(at).replace(/\n(?:[^\S\n]*\n)+(?=[^\S\n]*<)/g, "\n");
  }
  return raw;
}

export function renderStreamingMarkdown(raw: string): string {
  return renderMarkdown(stabilizePartialMarkdown(raw));
}

// A bounded FIFO cache of finished messages' HTML, shared by every bubble. Expanding a long
// transcript remounts every MessageBubble, which would otherwise re-run marked.parse + DOMPurify
// over each message again. The live bubble is never cached (its text changes every frame).
//
// Keyed by id, length AND a hash of the text: shared across bubbles and sessions, an id alone
// can come back with other words — a transcript id names a position in the history, and a
// rewind puts a different message at the same position.
const renderedMarkdownCache = new Map<string, string>();
const RENDERED_MARKDOWN_CACHE_MAX = 500;

function textHash(value: string): string {
  // FNV-1a, 32 bit: cheap next to a markdown parse, and only has to tell versions of one message apart.
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** `render`: another way to draw it, under ids of its own (stage/answerMarkup.ts). */
export function memoizedRenderMarkdown(id: string, raw: string, render: (raw: string) => string = renderMarkdown): string {
  if (id === "streaming") return render(raw);
  const key = `${id}:${raw.length}:${textHash(raw)}`;
  const cached = renderedMarkdownCache.get(key);
  if (cached !== undefined) return cached;
  const html = render(raw);
  renderedMarkdownCache.set(key, html);
  if (renderedMarkdownCache.size > RENDERED_MARKDOWN_CACHE_MAX) {
    const oldest = renderedMarkdownCache.keys().next().value;
    if (oldest !== undefined) renderedMarkdownCache.delete(oldest);
  }
  return html;
}
