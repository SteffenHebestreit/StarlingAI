import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanMarkup } from "./cleanMarkup";
import { renderMarkdown } from "./markdown";

// The sanitizer needs a browser. What it is given, and by which rules, is looked at here.
const { sanitize } = vi.hoisted(() => ({ sanitize: vi.fn((html: string, _rules?: Record<string, unknown>) => html) }));
vi.mock("dompurify", () => ({ default: { sanitize } }));
beforeEach(() => sanitize.mockClear());
afterEach(() => { vi.unstubAllGlobals(); });

/** Whose rules count for the whole page, the card of an approval among it. */
const STYLE = "<style>.approval-banner { opacity: 0 }</style>";
const forbidden = (): unknown[] => sanitize.mock.calls.map(([, rules]) => [rules?.["FORBID_TAGS"], rules?.["FORBID_ATTR"]]);
/** Its own style for the page, and what opens above everything at a click. */
const THE_RULE = [["style"], ["popover", "commandfor"]];

it("lets nothing in that gets at an approval's card", () => {
  cleanMarkup(STYLE);
  expect(forbidden()).toEqual([THE_RULE]);
  sanitize.mockClear();

  renderMarkdown(`Hallo ${STYLE}\n\n<div popover id="p">x</div>`);
  expect(sanitize.mock.calls[0]![0]).toContain(STYLE);
  expect(forbidden()).toEqual([THE_RULE]);
  sanitize.mockClear();

  // Once for the picture that is previewed, and once for the message around it.
  expect(renderMarkdown("```svg\n<svg><rect/></svg>\n```")).toContain("aria-label=\"SVG preview\"><svg><rect/></svg></div>");
  expect(forbidden()).toEqual([THE_RULE, THE_RULE]);
});

it("is asked wherever Markdown becomes markup: the answers, what the specialists wrote, and the pages to print", () => {
  const src = new URL("..", import.meta.url);
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).map((file) => file.replaceAll("\\", "/")).filter((file) => /\.(ts|vue)$/.test(file) && !file.endsWith(".test.ts"));
  const places = files.flatMap((file) => [...readFileSync(new URL(file, src), "utf8").matchAll(/(\w*\(?)marked\.parse\(/g)].map(([, asked]) => `${file}: ${asked}`));
  expect(places.sort()).toEqual([
    "components/SwarmStatusPanel.vue: cleanMarkup(",
    "composables/markdown.ts: cleanMarkup(",
    "pages/Chat.vue: cleanMarkup(",
    "pages/Sessions.vue: cleanMarkup(",
  ]);
  const panel = readFileSync(new URL("components/SwarmStatusPanel.vue", src), "utf8");
  expect(panel.match(/v-html="[^"]*"/g)).toEqual(["v-html=\"renderOutput(task.output)\""]);
});

it("shows a picture with a style of its own as an image, where that counts for the picture alone", () => {
  const drawn = { svg: "" };
  vi.stubGlobal("DOMParser", class { parseFromString(svg: string) { return { querySelector: () => (svg.startsWith("<svg>") ? { svg } : null) }; } });
  vi.stubGlobal("XMLSerializer", class { serializeToString(picture: typeof drawn) { return `${picture.svg}<!-- "well" formed -->`; } });
  const html = renderMarkdown(`\`\`\`svg\n<svg>${STYLE}<rect/></svg>\n\`\`\``);
  const [, address] = /<img alt="SVG preview" src="data:image\/svg\+xml,([^"]*)">/.exec(html)!;
  expect(decodeURIComponent(address!)).toBe(`<svg>${STYLE}<rect/></svg><!-- "well" formed -->`);
  expect(html).toContain("data-svg-mode=\"preview\"");
  expect(html).not.toContain(STYLE);
  // What only looks like a picture stays the code it is.
  expect(renderMarkdown(`\`\`\`svg\n<svgs>${STYLE}</svg>\n\`\`\``)).not.toContain("SVG preview");
});
