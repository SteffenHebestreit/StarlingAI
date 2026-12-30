import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { onAnswerClick } from "./answerClicks";
import { OWN_BLOCK } from "./markdown";

/** Clicks into the markup of an answer. The elements are invented, with what a click looks at. */
const copied: string[] = [];
let copying = Promise.resolve();
vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));
vi.mock("@/composables/clipboard", () => ({ writeClipboard: (text: string) => { copied.push(text); return copying; } }));
const opened: unknown[][] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { open: (...how: unknown[]) => { opened.push(how); } });
  vi.stubGlobal("document", { baseURI: "https://home.example/chat" });
  copied.length = 0; opened.length = 0; copying = Promise.resolve();
  return () => { vi.unstubAllGlobals(); vi.useRealTimers(); };
});

function click(target: unknown) {
  const event = { target, preventDefault: vi.fn(), stopPropagation: vi.fn() };
  onAnswerClick(event as unknown as MouseEvent);
  return event;
}
const classes = () => { const names = new Set<string>(); return { names, add: (name: string) => names.add(name), remove: (name: string) => names.delete(name), toggle: (name: string, on: boolean) => (on ? names.add(name) : names.delete(name)) }; };

function block({ own = true } = {}) {
  const button = (dataset: Record<string, string>) => {
    const made = { dataset, textContent: "Copy", classList: classes(), attributes: {} as Record<string, string>, setAttribute: (name: string, value: string) => { made.attributes[name] = value; }, closest: (what: string): unknown => (what === ".code-block" ? it : /copy-code|svg-mode-button/.test(what) ? made : null) };
    return made;
  };
  const [copy, preview, code] = [button({ copyCode: "1" }), button({ svgModeButton: "preview" }), button({ svgModeButton: "code" })];
  const it = {
    dataset: { svgMode: "preview" } as Record<string, string>, copy, preview, code,
    matches: (what: string) => own && what === `[${OWN_BLOCK}]`,
    querySelector: (what: string) => (what === ":scope > pre code" ? { textContent: "npm install vue" } : { textContent: "something else" }),
    querySelectorAll: () => [preview, code],
  };
  return it;
}

const link = (attributes: { href?: string; old?: string }) => {
  const a = { getAttribute: (name: string) => (name === "href" ? attributes.href ?? null : null), getAttributeNS: (space: string, name: string) => (space === "http://www.w3.org/1999/xlink" && name === "href" ? attributes.old ?? null : null) };
  return { closest: (what: string) => (what === "a" ? a : null) };
};

it("copies the code of the block it stands in, says so, and says when it could not", async () => {
  const { copy } = block();
  const event = click(copy);
  expect(copied).toEqual(["npm install vue"]);
  expect(event.preventDefault).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(0);
  expect([copy.textContent, ...copy.classList.names]).toEqual(["Copied", "code-block__copy--copied"]);
  await vi.advanceTimersByTimeAsync(1_800);
  expect([copy.textContent, ...copy.classList.names]).toEqual(["Copy"]);
  copying = Promise.reject(new Error("not allowed"));
  click(copy);
  await vi.advanceTimersByTimeAsync(0);
  expect([copy.textContent, ...copy.classList.names]).toEqual(["Failed", "code-block__copy--failed"]);
});

it("does nothing for a block an answer brought itself: it could copy other text than it shows", async () => {
  const foreign = block({ own: false });
  for (const button of [foreign.copy, foreign.code]) expect(click(button).preventDefault).not.toHaveBeenCalled();
  expect([copied, foreign.dataset["svgMode"]]).toEqual([[], "preview"]);
});

it("changes a block between the drawing and its code", () => {
  const drawing = block();
  click(drawing.code);
  expect([drawing.dataset["svgMode"], drawing.code.attributes["aria-pressed"], drawing.preview.attributes["aria-pressed"]]).toEqual(["code", "true", "false"]);
  expect([...drawing.code.classList.names]).toEqual(["code-block__toggle--active"]);
  click(drawing.preview);
  expect([drawing.dataset["svgMode"], drawing.code.attributes["aria-pressed"], [...drawing.code.classList.names]]).toEqual(["preview", "false", []]);
  expect(copied).toEqual([]);
});

it("shows one of the two, also against a component's own rules for them: those are loaded later, and win where they weigh as much", () => {
  const [style, bubble] = ["style.css", "components/MessageBubble.vue"].map((file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8").replace(/\/\*[^]*?\*\//g, ""));
  const weight = (selector: string): number => selector.match(/\.[\w-]+|\[[^\]]+\]/g)!.length;
  const hiding = [...style!.matchAll(/^([^\s{][^{}]*?\[data-svg-panel="\w+"\])(?:,| \{ display: none; \})/gm)].map(([, selector]) => weight(selector!));
  // A scoped rule has the component's own attribute as well.
  const theirs = [...bubble!.matchAll(/^([^\s{][^{}]*code-block__svg-preview[^{}]*) \{/gm)].map(([, selector]) => weight(selector!) + 1);
  expect([hiding.length, theirs.length]).toEqual([2, 2]);
  expect(Math.min(...hiding)).toBeGreaterThan(theirs[0]!);
});

it("opens a link in a new tab, also one of the workspace or in a drawing, and leaves the page where it is", () => {
  for (const [where, address] of [[{ href: "https://example.org/a" }, "https://example.org/a"], [{ href: "report.html" }, "https://home.example/report.html"], [{ old: " https://example.org/b " }, "https://example.org/b"]] as const) {
    expect(click(link(where)).preventDefault).toHaveBeenCalled();
    expect(opened.pop()).toEqual([address, "_blank", "noopener,noreferrer"]);
  }
});

it("lets a jump on the page be one, runs no script, and lets what is no address pass", () => {
  for (const href of ["#titel", "javascript:alert(1)", " JavaScript:alert(1)", ""]) expect(click(link({ href })).preventDefault).not.toHaveBeenCalled();
  expect(click(link({})).preventDefault).not.toHaveBeenCalled();
  expect(click(null).preventDefault).not.toHaveBeenCalled();
  // Made up by a model. The page must not be left for it either.
  expect(click(link({ href: "https://" })).preventDefault).toHaveBeenCalled();
  expect(opened).toEqual([]);
});

it("is asked wherever the chat draws an answer: in a message, in the preview of a file, and in what a specialist handed back", () => {
  const [bubble, status] = ["MessageBubble", "SwarmStatusPanel"].map((name) => readFileSync(new URL(`../components/${name}.vue`, import.meta.url), "utf8"));
  const asked = (page: string, what: string): boolean => new RegExp(String.raw`@click="onAnswerClick"\s*(?:>\s*<div(?:(?!v-html)[^])*)?v-html="${what}"`).test(page);
  expect(["renderedStreamingContent", "artifactPreview.html"].map((what) => asked(bubble!, what))).toEqual([true, true]);
  // The finished message takes the place of the one that is being written, in the same frame.
  expect(bubble).toMatch(/v-html="renderedStreamingContent"\s*\/>\s*<div\s+v-else-if="mainContent"[^>]*v-html="renderedContent"/);
  expect(asked(status!, String.raw`renderOutput\(task.output\)`)).toBe(true);
});
