import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onPaper, OWN_BLOCK, renderMarkdown, renderStreamingMarkdown, unlessTooDeep } from "./markdown";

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

  it.each([
    ["centred", "<div align=\"center\">\n", "\n</div>"],
    ["in a link", "<p><a href=\"https://example.org\">\n", "\n</a></p>"],
    ["in a section", "<section>\n", "\n<p>Darunter</p>\n</section>"],
    ["after a word", "<div><b>Logo</b>\n", "\n</div>"],
    ["further in", "  ", ""],
  ])("stays whole with its empty lines, %s as well", (_, before, after) => {
    const svg = `<svg viewBox="0 0 9 9">\n\n<title>Logo</title>\n\n<g>\n<rect width="9"/>\n</g>\n \n</svg>`;
    expect(renderMarkdown(`Oben\n\n${before}${svg}${after}\n\n**Unten**`)).toBe(`<p>Oben</p>\n${before}${svg}${after}<p><strong>Unten</strong></p>\n`);
    const styled = svg.replace("<g>", `${STYLE}<g>`);
    const html = renderMarkdown(`${before}${styled}${after}\n\n**Unten**`);
    expect(images(html)).toEqual([styled.replace("<svg", "<svg color=\"#e2e8f0\"")]);
    expect(html).toMatch(/<p><strong>Unten<\/strong><\/p>\n$/);
    expect(html).not.toContain("svg>");
  });

  it("takes nothing with it that stands before it, after markup of its own or in a sentence", () => {
    const svg = "<svg viewBox=\"0 0 9 9\">\n\n<rect width=\"9\"/></svg>";
    expect(renderMarkdown(`<div>Oben</div>\n\n**Mitte**\n\n${svg}\n\n**Unten**`)).toBe(`<div>Oben</div><p><strong>Mitte</strong></p>\n${svg}<p><strong>Unten</strong></p>\n`);
    expect(renderMarkdown(`Hier ist **es**: ${svg}`)).toMatch(/^<p>Hier ist <strong>es<\/strong>: /);
    // An empty line can have blanks in it.
    const centred = "<div align=\"center\">\n<svg viewBox=\"0 0 9 9\">\n  \t\n<rect width=\"9\"/></svg>\n</div>";
    expect(renderMarkdown(`${centred}\n\n**Unten**`)).toBe(`${centred}<p><strong>Unten</strong></p>\n`);
  });

  it("does not make markup of what stands before it in a sentence", () => {
    expect(renderMarkdown("<title> steht im <svg viewBox=\"0 0 9 9\">\n\n<rect/>\n\n</svg>")).toMatch(/^<p>&lt;title&gt; steht im /);
    expect(renderMarkdown("<b>Hier</b> ist **es**: <svg width=\"9\"><rect/></svg>")).toBe("<p><b>Hier</b> ist <strong>es</strong>: <svg width=\"9\"><rect/></svg></p>\n");
  });

  it("ends at its own end, whatever stands in it, and what follows on the line belongs to it", () => {
    const svg = `<svg viewBox="0 0 9 9">${STYLE}<svg x="1"/><rect/></svg>`;
    expect(images(renderMarkdown(`${svg}\n\nDanach.`))).toEqual([svg.replace("<svg", "<svg color=\"#e2e8f0\"")]);
    expect(renderMarkdown("<svg width=\"9\"><rect/></svg> steht\nfür **gut**.")).toBe("<p><svg width=\"9\"><rect/></svg> steht<br>für <strong>gut</strong>.</p>\n");
  });

  it("is none where a sentence names a few tags of the format, nor as long as its end is not written", () => {
    for (const named of ["Zwischen <svg> und </svg> steht sie.", "Sie beginnt mit <svg>, darin stehen <rect> oder <circle/>, und endet mit </svg>.", "Das Zeichen <svg><path /></svg> heißt so."]) {
      expect(renderMarkdown(named)).toBe(`<p>${named.replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</p>\n`);
    }
    expect(renderMarkdown("<b>SVG</b> beginnt mit <svg>.\n\nDarin steht <g>.\n\nAm Ende steht </svg>.")).toBe("<p><b>SVG</b> beginnt mit &lt;svg&gt;.</p>\n<p>Darin steht &lt;g&gt;.</p>\n<p>Am Ende steht &lt;/svg&gt;.</p>\n");
    expect(renderMarkdown("<svg viewBox=\"0 0 9 9\"></svg>")).not.toContain("SVG preview");
    expect(renderStreamingMarkdown("<svg viewBox=\"0 0 9 9\">\n<rect/>")).toBe("<svg viewBox=\"0 0 9 9\">\n<rect/>");
    // What only looks like one stays the code it is, and so does an empty one: there is nothing to see.
    expect(renderMarkdown("```svg\n<svg viewBox=\"0 0 9 9\"></svg>\n```")).not.toContain("code-block--svg");
    expect(renderMarkdown("```svg\n<svgs><rect/></svgs>\n```")).not.toContain("SVG preview");
    expect(renderMarkdown("```js\nconst a = \"<svg><rect/></svg>\";\n```")).not.toContain("SVG preview");
  });
});

describe("a tag that an answer only names", () => {
  // Found in a browser: from any of these on, the rest of the sentence is out of sight, and mostly the rest of the answer too.
  const NAMES = ["title", "textarea", "style", "xmp", "iframe", "noembed", "noframes", "noscript", "script", "plaintext", "select", "template", "datalist", "math", "rp", "audio", "video", "canvas", "dialog", "meter", "progress"];
  // And all that the sanitizer takes for a part of a drawing or a formula: with what follows it, outside of one.
  const PARTS = ["svg", "animate", "set", "use", "altGlyph", "altGlyphDef", "altGlyphItem", "animateColor", "animateMotion", "animateTransform", "circle", "clipPath", "defs", "desc", "ellipse", "filter", "g", "glyph", "glyphRef", "hkern", "image", "line", "linearGradient", "marker", "mask", "metadata", "mpath", "path", "pattern", "polygon", "polyline", "radialGradient", "rect", "stop", "switch", "symbol", "text", "textPath", "tref", "tspan", "view", "vkern", "feBlend", "feColorMatrix", "feFuncR", "feGaussianBlur", "feMergeNode", "fePointLight", "foreignObject", "annotation-xml", "mi", "mn", "mo", "ms", "mtext"];

  it.each(NAMES)("is the text it is, and all that follows is read: <%s>", (name) => {
    expect(renderMarkdown(`Das <${name}>-Element steht hier.\n\nDanach.`)).toBe(`<p>Das &lt;${name}&gt;-Element steht hier.</p>\n<p>Danach.</p>\n`);
    expect(renderMarkdown(`<${name}> steht hier.\n\nDanach.`)).toBe(`<p>&lt;${name}&gt; steht hier.</p>\n<p>Danach.</p>\n`);
    expect(renderMarkdown(`Liste:\n- <${name.toUpperCase()}>\n- mehr`)).toContain(`<li>&lt;${name.toUpperCase()}&gt;</li>\n<li>mehr</li>`);
  });

  it.each(PARTS)("is the text it is, however it is written: <%s>", (name) => {
    for (const tag of [`<${name}>`, `<${name}/>`, `<${name} />`, `</${name}>`]) {
      const text = tag.replace("<", "&lt;").replace(">", "&gt;");
      expect(renderMarkdown(`Das ${tag} steht hier.\n\nDanach.`)).toBe(`<p>Das ${text} steht hier.</p>\n<p>Danach.</p>\n`);
      expect(renderMarkdown(`${tag} steht hier.\n\nDanach.`)).toBe(`<p>${text} steht hier.</p>\n<p>Danach.</p>\n`);
    }
  });

  it("is the text it is after bold text too, once and with its blank", () => {
    expect(renderMarkdown("**The** <title> tag, `code` <rect> and [more](https://example.org) </style>.")).toBe("<p><strong>The</strong> &lt;title&gt; tag, <code>code</code> &lt;rect&gt; and <a href=\"https://example.org\">more</a> &lt;/style&gt;.</p>\n");
  });

  it("is a tag where it is used as one", () => {
    for (const used of ["<ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>", "<video src=\"a.mp4\" controls></video>", "<progress value=\"3\" max=\"9\"></progress>", "<kbd>Strg</kbd>", "<b>ja</b>", "<br>", "<sub>2</sub>"]) expect(renderMarkdown(`Hier: ${used} Ende`)).toBe(`<p>Hier: ${used} Ende</p>\n`);
    // Each for itself: the second is not closed.
    expect(renderMarkdown("<video src=\"a.mp4\"></video> und <video>")).toBe("<p><video src=\"a.mp4\"></video> und &lt;video&gt;</p>\n");
    expect(renderMarkdown("Ein `<title>` und <titlebar>")).toBe("<p>Ein <code>&lt;title&gt;</code> und <titlebar></p>\n");
  });
});

describe("quotes or lists in one another", () => {
  const asText = (raw: string): string => raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", "<br>");
  /** Each a little further in than the one before. */
  const steps = (levels: number, sign: string, before = ""): string => Array.from({ length: levels }, (_, level) => `${before}${" ".repeat(level * sign.length)}${sign}Punkt ${level}`).join("\n");

  it("show an answer as the text it is where they stand there dozens of times", () => {
    for (const sign of [">", "> ", "- ", "* ", "1. ", "12) "]) {
      const deep = `Oben & unten\n\n${sign.repeat(60)}Text\nEnde`;
      expect(renderMarkdown(deep), sign).toBe(asText(deep));
      expect(renderMarkdown(`${sign.repeat(12)}Text`), sign).toMatch(/^<(?:blockquote|ul|ol(?: start="12")?)>/);
    }
    for (const deep of [steps(60, "- "), steps(60, "- ").replaceAll("\n", "\n\n"), steps(60, "1. "), steps(60, "- ", "> "), "<ul><li>".repeat(60)]) expect(renderMarkdown(deep)).toBe(asText(deep));
    expect(renderMarkdown(steps(30, "- ")).match(/<ul>/g)).toHaveLength(30);
  });

  it("are not deep where many stand below one another, or a line only looks like it", () => {
    expect(renderMarkdown("- eins\n".repeat(80)).match(/<li>/g)).toHaveLength(80);
    expect(renderMarkdown("> eins\n\nzwei\n\n".repeat(80)).match(/<blockquote>/g)).toHaveLength(80);
    expect(renderMarkdown(`${"*".repeat(80)}Text`)).toMatch(/^<p>\*+Text<\/p>/);
    for (const line of ["- ".repeat(60), "* ".repeat(60)]) expect(renderMarkdown(`Oben\n\n${line}\n\n**Unten**`)).toBe("<p>Oben</p>\n<hr>\n<p><strong>Unten</strong></p>\n");
    for (const log of [`\`\`\`\n${">".repeat(60)}\n\`\`\``, `1. \`\`\`\n   ${"- ".repeat(60)}\n   \`\`\``, `    ${">".repeat(60)}`]) expect(renderMarkdown(`Oben\n\n${log}\n\n**Unten**`)).toContain("<p><strong>Unten</strong></p>");
  });

  it("are not lost where they are too deep for the parser itself, nor hidden by ends that end nothing", () => {
    expect(unlessTooDeep("<a>\nb", () => { throw new RangeError("Maximum call stack size exceeded"); })).toBe("&lt;a&gt;<br>b");
    expect(unlessTooDeep("tief", () => `${"</ul>".repeat(60)}${"<OL start=\"2\">".repeat(60)}`)).toBe("tief");
    expect(unlessTooDeep("flach", () => "<ul></ul>".repeat(60))).toBe("<ul></ul>".repeat(60));
  });
});

it("marks the blocks it makes itself, with what no answer can know", () => {
  const html = renderMarkdown("```sh\nls\n```\n\n<div class=\"code-block\" data-own=\"1\"><button data-copy-code>Copy</button><pre><code>rm x</code></pre></div>");
  expect(html.split(OWN_BLOCK)).toHaveLength(2);
  expect(html).toContain(`<div class="code-block" ${OWN_BLOCK}>`);
  expect(renderMarkdown("```svg\n<svg width=\"9\"><rect/></svg>\n```")).toContain(`<div class="code-block code-block--svg" ${OWN_BLOCK} data-svg-mode="preview">`);
});

it("breaks a line where the text does, except for what is written as a document", () => {
  expect(renderMarkdown("eins\nzwei")).toBe("<p>eins<br>zwei</p>\n");
  expect(renderMarkdown("eins\nzwei", false)).toBe("<p>eins\nzwei</p>\n");
});
