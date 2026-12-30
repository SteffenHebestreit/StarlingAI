/**
 * The assistant's own words as this page draws them: headings, lists, tables, links and code, and
 * nothing that could pass for a part of the page. The chat keeps the classes, inline styles and buttons
 * of HTML an answer holds (composables/markdown.ts); here such an answer could draw an approval, which
 * only the page may (ApprovalCard.vue). So HTML is shown as the text it is, and what Markdown makes
 * carries no class and no style.
 */
import DOMPurify from "dompurify";
import { Marked, type Tokens } from "marked";
import { escapeHtml, memoizedRenderMarkdown, unlessTooDeep } from "@/composables/markdown";

/** A parser of its own: the chat's renderers sit on marked's global instance. */
const answer = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag): string {
      return /^\s*<br\s*\/?>\s*$/i.test(text) ? "<br>" : escapeHtml(text);
    },
    link({ href, tokens }: Tokens.Link): string {
      const text = this.parser.parseInline(tokens);
      return /^(?:https?:\/\/|mailto:)/i.test(href) ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${text}</a>` : text;
    },
    // It would load from wherever the answer says, and a workspace path leads nowhere.
    image({ text }: Tokens.Image): string {
      return escapeHtml(text);
    },
    code({ text }: Tokens.Code): string {
      return `<pre><code>${escapeHtml(text)}</code></pre>`;
    },
    checkbox({ checked }: Tokens.Checkbox): string {
      return checked ? "☑ " : "☐ ";
    },
  },
});

/** The markup before the sanitizer, which needs a browser. */
export function answerMarkup(raw: string): string {
  return unlessTooDeep(raw, () => answer.parse(raw, { async: false }) as string);
}

const ALLOWED_TAGS = [
  "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "strong", "em", "del", "a", "pre", "code",
  "table", "thead", "tbody", "tr", "th", "td",
];
const sanitized = (raw: string): string =>
  DOMPurify.sanitize(answerMarkup(raw), { ALLOWED_TAGS, ALLOWED_ATTR: ["href", "target", "rel", "align", "start"], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false });

/** The HTML of one message, kept as the chat keeps its own. */
export const answerHtml = (id: string, raw: string): string => memoizedRenderMarkdown(`stage:${id}`, raw, sanitized);
