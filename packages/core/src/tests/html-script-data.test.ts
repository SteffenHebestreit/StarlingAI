import { describe, expect, it } from "vitest";
import {
  extractHtmlScriptData,
  parseLiteralAt,
  SCRIPT_DATA_HEADING,
  withHtmlScriptData,
  withScriptDataIfHtml,
} from "../retrieval/html-script-data.js";

// An invented garden-shed plan: a page that renders its cost table and its open points from a
// literal in an inline script, the way session 7afef123's upload did.
const SHED_PAGE = `<!doctype html><html><head><title>Shed plan</title></head><body>
<h1>Garden shed</h1>
<p>A small timber shed on a gravel bed, built over two weekends.</p>
<h2>Costs</h2>
<table id="costTable"><thead><tr><th>Item</th><th>EUR</th></tr></thead><tbody></tbody></table>
<h2>Open points</h2>
<ul id="openPoints"></ul>
<script>
window.SHED = {
  costs: [
    ["Timber frame and cladding, larch boards", 1450],
    ['Roof felt, battens and the rain gutter', 380],
    ["Gravel bed with a weed membrane underneath", 210],
  ],
  // the points still to settle
  open: [
    ["Permit", "Ask the town office whether a shed of 9 m\\u00b2 near the fence needs a permit."],
    ["Door", 'Decide between a single wide door and a double door for the lawn mower.'],
    ["Window", \`Order the window only after the frame is up, so the opening can be measured.\`],
  ],
};
document.getElementById("costTable").querySelector("tbody").innerHTML = SHED.costs.map(r => "<tr>").join("");
document.getElementById('openPoints').innerHTML = SHED.open.map(r => "<li>").join("");
</script>
</body></html>`;

const SHED_TEXT = "# Garden shed\n\nA small timber shed on a gravel bed, built over two weekends.\n\n## Costs\n\n| Item | EUR |\n\n## Open points";

describe("parseLiteralAt", () => {
  it("reads JavaScript literals a JSON parser rejects", () => {
    const src = `x = { a: 'one', "b": [1, 2.5, -3e2, 0x10,], c: \`tick\`, d: true, e: null, /* note */ f: "\\x41\\u00e9\\u{1F600}" , }`;
    const parsed = parseLiteralAt(src, src.indexOf("{"));
    expect(parsed?.value).toEqual({ a: "one", b: [1, 2.5, -300, 16], c: "tick", d: true, e: null, f: "Aé😀" });
    expect(parsed?.end).toBe(src.length);
  });

  it("gives up on code: a call, an identifier, an interpolated template", () => {
    for (const src of ["[fetch('/x'), 1]", "{ a: someVariable }", "[`total ${n}`]", "[1, 2"]) {
      expect(parseLiteralAt(src, 0)).toBeNull();
    }
  });
});

describe("extractHtmlScriptData", () => {
  it("appends the data a page fills its sections with, and names those sections", () => {
    const data = extractHtmlScriptData(SHED_PAGE, SHED_TEXT);
    expect(data.scriptFilledSections).toEqual(["Costs", "Open points"]);
    expect(data.appendix.startsWith(SCRIPT_DATA_HEADING)).toBe(true);
    expect(data.appendix).toContain("### window.SHED");
    expect(data.appendix).toContain("- Timber frame and cladding, larch boards | 1450");
    expect(data.appendix).toContain("- Permit | Ask the town office whether a shed of 9 m² near the fence needs a permit.");
    expect(data.appendix).toContain("- Window | Order the window only after the frame is up, so the opening can be measured.");
  });

  it("leaves out literals that are code or numbers, not prose", () => {
    const page = `<html><body><h2>Model</h2><canvas id="view"></canvas><script>
      const shader = { vertex: "void main(){ gl_Position = vec4(pos, 1.0); }", fragment: "precision highp float; uniform vec3 c; void main(){ gl_FragColor = vec4(c,1.0); }" };
      const table = [[0.1, 0.2, 0.3], [0.4, 0.5, 0.6], [0.7, 0.8, 0.9]];
      const icons = { shed: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" };
      // Two button labels are the page's controls, not its content.
      const labels = { save: "Save the shed plan now", close: "Close this dialog box" };
      document.getElementById("view");
    </script></body></html>`;
    expect(extractHtmlScriptData(page, "## Model").appendix).toBe("");
  });

  it("does not repeat prose the converter already extracted", () => {
    const page = `<html><body><ul id="tips"><li>Oil the larch boards every spring before the rain starts.</li><li>Keep the gutter clear of leaves after every autumn storm.</li><li>Check the roof felt for tears after the winter frost is over.</li></ul>
      <script>const tips = ["Oil the larch boards every spring before the rain starts.", "Keep the gutter clear of leaves after every autumn storm.", "Check the roof felt for tears after the winter frost is over.", "Air the shed on dry days so the tools inside do not rust away."];</script></body></html>`;
    const text = "- Oil the larch boards every spring before the rain starts.\n- Keep the gutter clear of leaves after every autumn storm.\n- Check the roof felt for tears after the winter frost is over.";
    expect(extractHtmlScriptData(page, text).appendix).toBe("");
  });

  it("reads a JSON data block", () => {
    const page = `<html><body><script type="application/json" id="shed-data">{"steps": ["Level the gravel bed and lay the membrane first.", "Raise the frame on the bed and brace the corners.", "Fit the cladding from the bottom up, overlapping each board.", "Lay the roof felt and fix the gutter last of all."]}</script></body></html>`;
    const data = extractHtmlScriptData(page, "");
    expect(data.appendix).toContain("### shed-data");
    expect(data.appendix).toContain("- Raise the frame on the bed and brace the corners.");
  });

  it("ignores scripts that are not JavaScript or JSON", () => {
    const page = `<html><body><script type="text/plain">const notes = ["Level the gravel bed and lay the membrane first.", "Raise the frame on the bed and brace the corners.", "Fit the cladding from the bottom up, overlapping each board.", "Lay the roof felt and fix the gutter last of all of them."];</script></body></html>`;
    expect(extractHtmlScriptData(page, "").appendix).toBe("");
  });
});

describe("withHtmlScriptData", () => {
  it("puts a note at the head and the data at the end", () => {
    const text = withHtmlScriptData(SHED_PAGE, SHED_TEXT);
    expect(text.startsWith("> Note: this page fills 2 sections in with JavaScript (Costs; Open points)")).toBe(true);
    expect(text).toContain("appended at the end");
    expect(text.indexOf(SHED_TEXT)).toBeGreaterThan(0);
    expect(text.indexOf(SCRIPT_DATA_HEADING)).toBeGreaterThan(text.indexOf(SHED_TEXT));
  });

  it("says a script-filled section is missing when its data is not on the page", () => {
    const page = `<html><body><h2>Price list</h2><table id="prices"><tbody></tbody></table>
      <script>fetch("/prices.json").then(r => r.json()).then(rows => { document.getElementById("prices").innerHTML = rows.join(""); });</script></body></html>`;
    const text = withHtmlScriptData(page, "## Price list");
    expect(text).toContain("fills one section in with JavaScript (Price list)");
    expect(text).toContain("is NOT in this text");
    expect(text).not.toContain(SCRIPT_DATA_HEADING);
  });

  it("leaves a page whose scripts fill nothing and carry no data unchanged", () => {
    const page = `<html><body><h2>Shed</h2><p>Built in May.</p><script>console.log("ready");</script></body></html>`;
    expect(withHtmlScriptData(page, "## Shed\n\nBuilt in May.")).toBe("## Shed\n\nBuilt in May.");
  });
});

describe("withScriptDataIfHtml", () => {
  const bytes = new TextEncoder().encode(SHED_PAGE);

  it("adds the script data to an HTML document, by type or by name", () => {
    expect(withScriptDataIfHtml(bytes, "shed.bin", "text/html; charset=utf-8", SHED_TEXT)).toContain(SCRIPT_DATA_HEADING);
    expect(withScriptDataIfHtml(bytes, "shed.htm", "application/octet-stream", SHED_TEXT)).toContain(SCRIPT_DATA_HEADING);
  });

  it("leaves any other document's text alone", () => {
    expect(withScriptDataIfHtml(bytes, "shed.pdf", "application/pdf", SHED_TEXT)).toBe(SHED_TEXT);
  });
});
