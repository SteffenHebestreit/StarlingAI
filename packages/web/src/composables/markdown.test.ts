import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onPaper, OWN_BLOCK, renderMarkdown, renderStreamingMarkdown } from "./markdown";

// The sanitizer and the drawing itself need a browser: here a drawing stays the text it is written as.
vi.mock("dompurify", () => ({
  default: {
    sanitize: (html: string, rules?: Record<string, unknown>) => (rules?.["RETURN_DOM_FRAGMENT"] ? {
      querySelector: () => ({ outerHTML: html, querySelector: (what: string) => (html.includes(`<${what}`) ? {} : null), hasAttribute: (name: string) => new RegExp(`^<svg[^>]* ${name}=`).test(html) }),
    } : html),
  },
}));
beforeEach(() => vi.stubGlobal("XMLSerializer", class { serializeToString({ outerHTML }: { outerHTML: string }) { return outerHTML; } }));
afterEach(() => { vi.unstubAllGlobals(); });

const STYLE = "<style>.a { fill: red }</style>";
/** The drawings an answer shows as images, each as the markup it is made of. */
const images = (html: string): string[] => [...html.matchAll(/<img alt="SVG preview" src="data:image\/svg\+xml,([^"]*)">/g)].map(([, address]) => decodeURIComponent(address!));

describe("a drawing in an answer", () => {
  it("is an image when it brings a style, in a fence and without one: there it counts for the drawing alone", () => {
    const svg = `<svg viewBox="0 0 9 9">${STYLE}<rect class="a"/></svg>`;
    const inked = svg.replace("<svg", "<svg color=\"#e2e8f0\"");
    const fenced = renderMarkdown(`\`\`\`svg\n${svg}\n\`\`\``);
    expect(images(fenced)).toEqual([inked]);
    expect(fenced).toContain("data-svg-mode=\"preview\"");
    // The code beside it is text.
    expect(fenced).not.toContain(STYLE);
    expect(renderMarkdown(`Hier:\n\n${svg}\n\nDanach.`)).toBe(`<p>Hier:</p>\n${fenced.match(/<img alt="SVG preview"[^>]*>/)![0]}<p>Danach.</p>\n`);
    expect(images(renderMarkdown(`Das Zeichen ${svg} steht für **gut**.`))).toEqual([inked]);
    expect(renderMarkdown(`Das Zeichen ${svg} steht für **gut**.`)).toContain("<strong>gut</strong>");
  });

  it("takes the colour of the text around it, and on paper a dark one, unless it has a colour itself", () => {
    const light = renderMarkdown(`<svg width="9">${STYLE}<path/></svg>`);
    expect(images(onPaper(light))).toEqual([`<svg color="#111111" width="9">${STYLE}<path/></svg>`]);
    const own = renderMarkdown(`<svg width="9" color="#00f">${STYLE}<path/></svg>`);
    expect(images(own)).toEqual([`<svg width="9" color="#00f">${STYLE}<path/></svg>`]);
    expect(onPaper(own)).toBe(own);
  });

  it("stands in the page as it is without a style", () => {
    const svg = "<svg width=\"9\"><rect/></svg>";
    expect(renderMarkdown(`Vorher\n${svg}\nDanach`)).toBe(`<p>Vorher</p>\n${svg}\n<p>Danach</p>\n`);
    expect(renderMarkdown(`- eins ${svg}\n- zwei`)).toContain(`<li>eins ${svg}</li>`);
  });

  it("stays whole: with empty lines, with what looks like Markdown, and with another one inside", () => {
    const svg = `<svg viewBox="0 0 9 9">\n\n    <text>*eins* und _zwei_</text>\n\n<svg x="1"><rect/></svg>\n# drei\n</svg>`;
    expect(renderMarkdown(`${svg}\n\nDanach.`)).toBe(`${svg}<p>Danach.</p>\n`);
    expect(images(renderMarkdown(`\`\`\`html\n<p>x</p>${svg.replace("<text>", `${STYLE}<text>`)}<p>y</p>\n\`\`\``))).toHaveLength(1);
  });

  it("is none between two names in a sentence, nor as long as its end is not written", () => {
    expect(renderMarkdown("Zwischen <svg> und </svg> steht sie.")).toBe("<p>Zwischen &lt;svg&gt; und &lt;/svg&gt; steht sie.</p>\n");
    expect(renderStreamingMarkdown("<svg viewBox=\"0 0 9 9\">\n<rect/>")).toBe("<svg viewBox=\"0 0 9 9\">\n<rect/>");
    // What only looks like one stays the code it is.
    expect(renderMarkdown("```svg\n<svgs><rect/></svgs>\n```")).not.toContain("SVG preview");
    expect(renderMarkdown("```js\nconst a = \"<svg><rect/></svg>\";\n```")).not.toContain("SVG preview");
  });
});

describe("a tag that an answer only names", () => {
  // Found in a browser: from any of these on, the rest of the sentence is out of sight, and mostly the rest of the answer too.
  const NAMES = ["title", "textarea", "style", "xmp", "iframe", "noembed", "noframes", "noscript", "script", "plaintext", "select", "template", "datalist", "math", "rp", "svg", "audio", "video", "canvas", "dialog", "meter", "progress"];

  it.each(NAMES)("is the text it is, and all that follows is read: <%s>", (name) => {
    expect(renderMarkdown(`Das <${name}>-Element steht hier.\n\nDanach.`)).toBe(`<p>Das &lt;${name}&gt;-Element steht hier.</p>\n<p>Danach.</p>\n`);
    expect(renderMarkdown(`<${name}> steht hier.\n\nDanach.`)).toBe(`<p>&lt;${name}&gt; steht hier.</p>\n<p>Danach.</p>\n`);
    expect(renderMarkdown(`Liste:\n- <${name.toUpperCase()}>\n- mehr`)).toContain(`<li>&lt;${name.toUpperCase()}&gt;</li>\n<li>mehr</li>`);
  });

  it("is a tag where it is used as one", () => {
    for (const used of ["<video src=\"a.mp4\" controls></video>", "<progress value=\"3\" max=\"9\"></progress>", "<kbd>Strg</kbd>", "<b>ja</b>", "<br>", "<sub>2</sub>"]) expect(renderMarkdown(`Hier: ${used} Ende`)).toBe(`<p>Hier: ${used} Ende</p>\n`);
    // Each for itself: the second is not closed.
    expect(renderMarkdown("<video src=\"a.mp4\"></video> und <video>")).toBe("<p><video src=\"a.mp4\"></video> und &lt;video&gt;</p>\n");
    expect(renderMarkdown("Ein `<title>` und <titlebar>")).toBe("<p>Ein <code>&lt;title&gt;</code> und <titlebar></p>\n");
  });
});

it("shows an answer as the text it is where quotes or lists stand dozens of times in one another", () => {
  for (const sign of [">", "> ", "- ", "* ", "1. ", "12) "]) {
    const deep = `Oben & unten\n${sign.repeat(60)}Text\nEnde`;
    expect(renderMarkdown(deep), sign).toBe(deep.replace("&", "&amp;").replaceAll(">", "&gt;").replaceAll("\n", "<br>"));
    expect(renderMarkdown(`${sign.repeat(12)}Text`), sign).toMatch(/^<(?:blockquote|ul|ol(?: start="12")?)>/);
  }
  // Neither a long list nor a line of stars is deep.
  expect(renderMarkdown("- eins\n".repeat(80)).match(/<li>/g)).toHaveLength(80);
  expect(renderMarkdown(`${"*".repeat(80)}Text`)).toMatch(/^<p>\*+Text<\/p>/);
});

it("marks the blocks it makes itself, with what no answer can know", () => {
  const html = renderMarkdown("```sh\nls\n```\n\n<div class=\"code-block\" data-own=\"1\"><button data-copy-code>Copy</button><pre><code>rm x</code></pre></div>");
  expect(html.split(OWN_BLOCK)).toHaveLength(2);
  expect(html).toContain(`<div class="code-block" ${OWN_BLOCK}>`);
  expect(renderMarkdown("```svg\n<svg><rect/></svg>\n```")).toContain(`<div class="code-block code-block--svg" ${OWN_BLOCK} data-svg-mode="preview">`);
});

it("breaks a line where the text does, except for what is written as a document", () => {
  expect(renderMarkdown("eins\nzwei")).toBe("<p>eins<br>zwei</p>\n");
  expect(renderMarkdown("eins\nzwei", false)).toBe("<p>eins\nzwei</p>\n");
});
