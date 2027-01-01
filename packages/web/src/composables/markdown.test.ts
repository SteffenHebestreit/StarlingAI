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
    ["in a link of its own", "<a href=\"https://example.org\">", "</a>"],
    ["below the end of another block", "</section>\n", ""],
    ["in a section", "<section>\n", "\n<p>Darunter</p>\n</section>"],
    ["after a word", "<div><b>Logo</b>\n", "\n</div>"],
    ["after a word on its line", "<b>Logo</b> ", ""],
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

  it("stays whole beside another one, both with empty lines, and each with a style is an image", () => {
    const [one, two] = ["1", "2"].map((n) => `<svg viewBox="0 0 9 ${n}">\n\n<rect width="${n}"/>\n\n</svg>`) as [string, string];
    for (const between of ["\n", " ", "\n<br>\n"]) expect(renderMarkdown(`<p align="center">\n${one}${between}${two}\n</p>\n\n**Unten**`)).toBe(`<p align="center">\n${one}${between}${two}\n</p><p><strong>Unten</strong></p>\n`);
    // Also when only the second has them.
    const [flat, styled] = ["<svg width=\"9\"><rect/></svg>", two.replace("<rect", `${STYLE}<rect`)];
    expect(renderMarkdown(`<div>\n${flat}\n${two}\n</div>\n\n**Unten**`)).toBe(`<div>\n${flat}\n${two}\n</div><p><strong>Unten</strong></p>\n`);
    expect(images(renderMarkdown(`<div>\n${styled}\n${styled}\n</div>`))).toHaveLength(2);
    // Beside an empty one as well. Another block is another one.
    expect(renderMarkdown(`<div>\n${one}\n<svg></svg>\n</div>\n\n**Unten**`)).toBe(`<div>\n${one}\n<svg></svg>\n</div><p><strong>Unten</strong></p>\n`);
    expect(renderMarkdown(`<div>\n${one}\n</div>\n\n**Mitte**\n\n${two}`)).toBe(`<div>\n${one}\n</div><p><strong>Mitte</strong></p>\n${two}`);
  });

  it("is not looked for where a block has an end of its own", () => {
    for (const inside of ["<svg width=\"9\">\n\n<rect/>\n</svg>\n\n**eins**", "<title>\n\n**eins**"]) {
      const html = renderMarkdown(`<pre>\n${inside}\n</pre>\n\n**Unten**`);
      expect(html.replace(/\s+(?=<p>)/, "")).toBe(`<pre>\n${inside}\n</pre><p><strong>Unten</strong></p>\n`);
      // Nobody sees a comment.
      expect(renderMarkdown(`<!--\n${inside}\n-->\n\n**Unten**`)).toBe("<p><strong>Unten</strong></p>\n");
    }
  });

  it.each([
    ["a component's name", "<Icon> sieht so aus:"],
    ["bold as a tag", "<b>Variante 1</b> hat zwei Teile:"],
    ["a key", "<kbd>icon.tsx</kbd>"],
    ["a link", "<a href=\"https://example.org\">Quelle</a>:"],
    ["an address", "<https://example.org/icon>"],
  ])("in a block of code stays in it, right below a line that begins with %s", (_, line) => {
    const code = "```tsx\nexport const Icon = () => (\n  <svg width=\"24\">\n    <path d=\"M3 3h18\"/>\n\n    <path d=\"M3 12h18\"/>\n  </svg>\n);\n```";
    const alone = renderMarkdown(code);
    expect(alone).toContain("data-copy-code");
    expect(renderMarkdown(`${line}\n${code}\n\nDanach.`)).toBe(`${renderMarkdown(line)}${alone}<p>Danach.</p>\n`);
    expect(renderMarkdown(`1. ${line}\n   ${code.replaceAll("\n", "\n   ")}\n2. zwei`)).toContain(alone);
  });

  // What another computer said stands in an answer so (core: agent/linked-computers/updates.ts). Drawn, it was a link somebody could click.
  it("is none in a block that is marked as text", () => {
    const svg = "<svg viewBox=\"0 0 9 9\"><a href=\"https://example.org\"><text>Anmelden</text></a></svg>";
    expect(renderMarkdown(`\`\`\`\n${svg}\n\`\`\``)).toContain(svg);
    const html = renderMarkdown(`\`\`\`text\n${svg}\n\`\`\``);
    expect(html).not.toMatch(/<(?:svg|a|img)\b|data-svg/);
    expect(html).toContain("&lt;a href=&quot;https://example.org&quot;&gt;");
  });

  it("is none where a line that begins with a tag names its parts in backticks, and stands for itself right below one", () => {
    expect(renderMarkdown("<b>1.</b> Beginne mit `<svg width=\"24\">`.\n\n<b>2.</b> Setze `<rect/>` hinein.\n\n<b>3.</b> Schließe mit `</svg>`.")).toBe("<p><b>1.</b> Beginne mit <code>&lt;svg width=&quot;24&quot;&gt;</code>.</p>\n<p><b>2.</b> Setze <code>&lt;rect/&gt;</code> hinein.</p>\n<p><b>3.</b> Schließe mit <code>&lt;/svg&gt;</code>.</p>\n");
    const svg = "<svg viewBox=\"0 0 9 9\">\n\n<rect width=\"9\"/>\n\n</svg>";
    expect(renderMarkdown(`<b>Logo</b> mit **zwei** Teilen:\n${svg}\n\nEnde`)).toBe(`<p><b>Logo</b> mit <strong>zwei</strong> Teilen:</p>\n${svg}<p>Ende</p>\n`);
    expect(renderMarkdown(`<https://example.org/logo>\n${svg}`)).toBe(`<p><a href="https://example.org/logo">https://example.org/logo</a></p>\n${svg}`);
  });

  it("grows part by part while it is written, and shows none of its code", () => {
    for (const [before, after] of [["", ""], ["<div align=\"center\">\n", "\n</div>"], ["```js\nconst a = 1;\n```\n\n", ""]] as const) {
      const lines = `${before}<svg viewBox="0 0 9 9">\n\n<defs>\n<linearGradient id="a"/>\n</defs>\n \n\n<g>\n\n<rect width="1"/>\n\n<rect width="2"/>\n</g>\n\n</svg>${after}\n\nDanach.`.split("\n");
      const shown = lines.map((_, at) => renderStreamingMarkdown(lines.slice(0, at + 1).join("\n")));
      for (const html of shown) expect(html).not.toMatch(/&lt;(?!\/?div)/);
      const parts = shown.map((html) => html.match(/<rect/g)?.length ?? 0);
      expect(parts).toEqual([...parts].sort());
      expect(new Set(parts)).toEqual(new Set([0, 1, 2]));
      expect(shown.at(-1)).toMatch(/<p>Danach\.<\/p>\n$/);
    }
    // A sentence that only begins with its tag goes on in paragraphs, and a finished one leaves the others alone.
    expect(renderStreamingMarkdown("<svg viewBox=\"0 0 9 9\"> beginnt sie.\n\nDanach **mehr**.\n\n- eins")).toMatch(/<p>Danach <strong>mehr<\/strong>\.<\/p>\n<ul>/);
    for (const before of ["<svg width=\"9\"><rect/></svg>", "```html\n<svg viewBox=\"0 0 9 9\">\n```"]) {
      const whole = `${before}\n\n<b>Danach</b>\n\n<i>mehr</i>`;
      expect(renderStreamingMarkdown(whole)).toBe(renderMarkdown(whole));
    }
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
      expect(renderMarkdown(`${tag}\nsteht hier.\n\nDanach.`)).toBe(`<p>${text}<br>steht hier.</p>\n<p>Danach.</p>\n`);
    }
    // With something in it as well: left as markup it would be open, for its end is text.
    if (name !== "svg") expect(renderMarkdown(`Das <${name} x="1">Feld</${name}> steht hier.\n\n<${name} x="1"/>\n\nDanach.`)).toBe(`<p>Das &lt;${name} x=&quot;1&quot;&gt;Feld&lt;/${name}&gt; steht hier.</p>\n<p>&lt;${name} x=&quot;1&quot;/&gt;</p>\n<p>Danach.</p>\n`);
  });

  it.each([
    ["the style of a page", "<div class=\"card\">\n<style>\n.card { color: red }", ".card b { color: blue }\n</style>\n<b>Hallo</b>\n</div>"],
    ["an element of some XML", "<project>\n<name>x</name>\n<desc lang=\"de\">\nText", "</desc>\n</project>"],
    ["one that never ends", "<project>\n<br>\n<filter>", "src/main"],
    ["one beside another that ends", "<project>\n<title>x</title><Title>", "y</Title>"],
    ["one around another that ends", "<project>\n<desc>\n<desc>x</desc>", "y\n</desc>\n</project>"],
  ])("is the text it is where a block of markup ends before it does: %s", (_, above, below) => {
    const html = renderMarkdown(`${above}\n\n${below}\n\nDanach **mehr**.`);
    expect(html).toMatch(/<p>Danach <strong>mehr<\/strong>\.<\/p>\n$/);
    expect(html).not.toMatch(/<\/?(?:style|desc|filter|title)/i);
    expect(html).toMatch(/&lt;(?:style|desc|filter|title)/i);
  });

  it("is markup where its block holds it whole", () => {
    for (const whole of ["<section>\n<style>.a { color: red }</style>\n<p>x</p>\n</section>", "<details>\n<summary>Mehr</summary>\n<STYLE>.b { color: red }</style>", "<div>\n<g><rect width=\"3\"/>\n</div>", "<table>\n<tr><td><svg width=\"9\"><g><rect/></g></svg></td></tr>\n</table>"]) {
      expect(renderMarkdown(`${whole}\n\nDanach.`)).toBe(`${whole}<p>Danach.</p>\n`);
    }
    // The last block as well: `<rect>` would take the end of the sentence.
    expect(renderMarkdown("</div>\n- eins\n- Das `<rect>` steht hier.")).toContain("<li>Das <code>&lt;rect&gt;</code> steht hier.</li>");
    // Cut off in the middle of a drawing: what there is of it is seen.
    expect(renderMarkdown("<div>\n<svg viewBox=\"0 0 9 9\">\n<g>\n<rect/>\n\nDanach")).toMatch(/^<div>\n<svg viewBox="0 0 9 9">\n<g>\n<rect\/>/);
  });

  it("is the text it is below a drawing in the same block, and beside a comment", () => {
    const svg = "<svg viewBox=\"0 0 9 9\">\n\n<rect/>\n\n</svg>";
    expect(renderMarkdown(`<p>${svg}</p>\n<kbd>a</kbd> \`<rect>\` **b**\n\nDanach.`)).toMatch(/<kbd>a<\/kbd> <code>&lt;rect&gt;<\/code> <strong>b<\/strong><\/p>\n<p>Danach\.<\/p>\n$/);
    expect(renderMarkdown("Ein <rect> steht <!-- x\ny --> hier <!-- z -->.")).toBe("<p>Ein &lt;rect&gt; steht  hier .</p>\n");
    expect(renderMarkdown("<div><!-- x --><b>Oben</b><!-- y --></div>")).toBe("<div><b>Oben</b></div>");
    // Cut off by an empty line it is over as well.
    expect(renderMarkdown("<div>Oben</div>\n<!-- x\n\ny -->\n\n**Unten**")).toBe("<div>Oben</div>\n<p>y --&gt;</p>\n<p><strong>Unten</strong></p>\n");
  });

  it("is the text it is after bold text too, once and with its blank", () => {
    expect(renderMarkdown("**The** <title> tag, `code` <rect> and [more](https://example.org) </style>.")).toBe("<p><strong>The</strong> &lt;title&gt; tag, <code>code</code> &lt;rect&gt; and <a href=\"https://example.org\">more</a> &lt;/style&gt;.</p>\n");
  });

  it("is the picture browsers show for it when it is an image with an address", () => {
    expect(renderMarkdown("Hier: <image width=\"9\" src=\"https://example.org/a.png\"> Ende")).toBe("<p>Hier: <image width=\"9\" src=\"https://example.org/a.png\"> Ende</p>\n");
    expect(renderMarkdown("Hier: <Image source={logo}/> Ende")).toBe("<p>Hier: &lt;Image source={logo}/&gt; Ende</p>\n");
  });

  it("is not one that only begins with the same letters", () => {
    for (const other of ["<text-field>Name</text-field>", "<g-emoji>ja</g-emoji>"]) expect(renderMarkdown(`Hier: ${other} Ende`)).toBe(`<p>Hier: ${other} Ende</p>\n`);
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
