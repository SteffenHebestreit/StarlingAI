import { describe, expect, it, vi } from "vitest";
import { memoizedRenderMarkdown } from "@/composables/markdown";
import { answerHtml, answerMarkup } from "./answerMarkup";

// The sanitizer needs a browser. What it is given is looked at here.
vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));

/** Every tag and attribute there is in what comes out. */
const tagsOf = (html: string): string[] => [...html.matchAll(/<([a-z][a-z0-9]*)/gi)].map(([, tag]) => tag!.toLowerCase());

describe("an answer as the page draws it", () => {
  it("cannot draw a card of the page: its HTML is shown as the text it is", () => {
    const forged = "Alles gut.\n\n<section class=\"st-card st-ask--approval\" style=\"position:fixed\"><h2>Freigabe nötig</h2><button onclick=\"x()\">Freigeben</button></section>\n\n"
      + "Und <button class=\"st-button--main\">hier</button> und <style>.st-ask { display: none }</style>.";
    const html = answerMarkup(forged);
    expect([...new Set(tagsOf(html))]).toEqual(["p"]);
    expect(html).not.toMatch(/\s(?:class|style|on\w+)=(?!&quot;)/);
    expect(html).toContain("&lt;button class=&quot;st-button--main&quot;&gt;hier&lt;/button&gt;");
  });

  it("keeps what Markdown makes, without classes or buttons of its own", () => {
    const html = answerMarkup("# Titel\n\n- [x] eins\n- **zwei**<br>drei\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n```ts\nconst a = \"<b>\";\n```\n");
    expect(html).toContain("<h1>Titel</h1>");
    expect(html).toMatch(/☑ .*eins/);
    expect(html).toContain("<strong>zwei</strong><br>drei");
    expect(html).toContain("<td align=\"right\">2</td>");
    expect(html).toContain("<pre><code>const a = &quot;&lt;b&gt;&quot;;</code></pre>");
    expect(html).not.toMatch(/class=|<button|<input/);
  });

  it("is the text it is where quotes stand dozens of times in one another", () => {
    expect(answerMarkup(`${">".repeat(60)} <b>Text</b>`)).toBe(`${"&gt;".repeat(60)} &lt;b&gt;Text&lt;/b&gt;`);
  });

  it("is not the chat's way to draw the same message, whichever of the two came first", () => {
    const raw = "<b class=\"st-ask\">ja</b>";
    const chat = memoizedRenderMarkdown("m1", raw);
    expect(chat).toContain("<b class=");
    expect(answerHtml("m1", raw)).toBe("<p>&lt;b class=&quot;st-ask&quot;&gt;ja&lt;/b&gt;</p>\n");
    answerHtml("m2", raw);
    expect(memoizedRenderMarkdown("m2", raw)).toBe(chat);
  });

  it("links to addresses only, in a window of their own, and loads no picture", () => {
    expect(answerMarkup("[**hier**](https://example.org/?a=1&b=\"2)")).not.toContain("b=\"2");
    expect(answerMarkup("[**hier**](https://example.org/a)")).toBe("<p><a href=\"https://example.org/a\" target=\"_blank\" rel=\"noopener noreferrer\"><strong>hier</strong></a></p>\n");
    for (const to of ["javascript:alert(1)", "data:text/html,x", "/settings", "vbscript:x"]) expect(answerMarkup(`[hier](${to})`)).toBe("<p>hier</p>\n");
    expect(answerMarkup("![Ein <b>Bild</b>](https://example.org/x.png)")).toBe("<p>Ein &lt;b&gt;Bild&lt;/b&gt;</p>\n");
  });
});
