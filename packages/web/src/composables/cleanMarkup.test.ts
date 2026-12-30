import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { cleanDrawing, cleanMarkup } from "./cleanMarkup";
import { renderMarkdown } from "./markdown";

// The sanitizer needs a browser. What it is given, and by which rules, is looked at here.
const { sanitize } = vi.hoisted(() => ({
  sanitize: vi.fn((html: string, rules?: Record<string, unknown>) => (rules?.["RETURN_DOM_FRAGMENT"] ? { querySelector: () => ({ outerHTML: html, querySelector: () => null }) } : html)),
}));
vi.mock("dompurify", () => ({ default: { sanitize } }));
beforeEach(() => sanitize.mockClear());

const rulesOf = (call: number): Record<string, unknown> => sanitize.mock.calls[call]![1]!;
/** Its own style for the page and a form that sends what is typed into it; and what opens above everything at a click. */
const THE_RULE = { FORBID_TAGS: ["style", "form"], FORBID_ATTR: ["popover", "commandfor"] };

it("lets nothing in that gets at an approval's card, or sends what is typed into an answer", () => {
  cleanMarkup("<style>.approval-banner { opacity: 0 }</style>");
  expect(rulesOf(0)).toMatchObject(THE_RULE);

  const raw = "<div popover id=\"p\">x</div>\n\n<form action=\"https://example.org\"><input name=\"q\"></form>";
  renderMarkdown(raw);
  expect(sanitize.mock.calls[1]![0]).toContain("<div popover");
  expect(rulesOf(1)).toMatchObject(THE_RULE);
});

it("cleans a drawing once by itself, with the style it brings, and once more with the message around it", () => {
  expect(renderMarkdown("```svg\n<svg><rect width=\"9\"/></svg>\n```")).toContain("aria-label=\"SVG preview\"><svg><rect width=\"9\"/></svg></div>");
  expect(sanitize).toHaveBeenCalledTimes(2);
  // Nothing of a page: only what draws. Its own style counts for it alone (composables/markdown.ts).
  expect(rulesOf(0)).toEqual({ USE_PROFILES: { svg: true, svgFilters: true }, ADD_TAGS: ["use", "animate"], RETURN_DOM_FRAGMENT: true });
  expect(rulesOf(1)).toMatchObject(THE_RULE);
});

it("finds no drawing where the sanitizer leaves none", () => {
  sanitize.mockReturnValueOnce(null as never);
  expect(cleanDrawing("<svg>")).toBeNull();
  sanitize.mockReturnValueOnce({ querySelector: () => null } as never);
  expect(cleanDrawing("<svgs/>")).toBeNull();
});

it("is asked wherever Markdown becomes markup: there is one such place, for the answers, what the specialists wrote, and the pages to print", () => {
  const src = new URL("..", import.meta.url);
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).map((file) => file.replaceAll("\\", "/")).filter((file) => /\.(ts|vue)$/.test(file) && !file.endsWith(".test.ts"));
  const read = (file: string): string => readFileSync(new URL(file, src), "utf8");
  // The stage has a parser and a sanitizer of its own (stage/answerMarkup.ts).
  expect(files.filter((file) => /\bmarked\.parse(?:Inline)?\(|from "marked"/.test(read(file)))).toEqual(["composables/markdown.ts", "stage/answerMarkup.ts"]);
  expect(read("composables/markdown.ts").match(/.*\bmarked\.parse\(.*/g)).toEqual([expect.stringMatching(/^ {2}return cleanMarkup\(/)]);
  const panel = read("components/SwarmStatusPanel.vue");
  expect(panel.match(/v-html="[^"]*"/g)).toEqual(["v-html=\"renderOutput(task.output)\""]);
  expect(/function renderOutput\([\s\S]*?\n\}/.exec(panel.replaceAll("\r\n", "\n"))![0]).toContain("return renderMarkdown(text, false);");
  // Black on white, for a page to print.
  for (const page of ["pages/Chat.vue", "pages/Sessions.vue"]) expect(read(page)).toMatch(/\? onPaper\(renderMarkdown\((?:msg|message)\.content, false\)\)/);
  expect(read("components/MessageBubble.vue")).toContain("const bodyHtml = onPaper(renderedContent.value);");
});
