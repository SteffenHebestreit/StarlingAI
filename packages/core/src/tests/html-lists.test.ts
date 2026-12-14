/**
 * Lists of repeated records read as tables (tools/html-lists.ts), and computed over like the pages
 * of one <table> (tools/html-tables.ts computeTables). The shop is invented (fixtures/card-shop.ts).
 */
import { describe, expect, it } from "vitest";
import { computeTables, newCellBudget, parseHtmlTables, type PageInput } from "../tools/html-tables.js";
import { findItemLists, LIST_LIMITS, listTablesForPages } from "../tools/html-lists.js";
import { PAGE_1_CARDS, PAGE_2_CARDS, shopPage } from "./fixtures/card-shop.js";

const PAGE_1 = shopPage(PAGE_1_CARDS, 1, 2);
const PAGE_2 = shopPage(PAGE_2_CARDS, 2, 2);

/** The pages as web_table reads them: tables parsed, then the lists added over all pages at once. */
function read(htmls: string[]): PageInput[] {
  const budget = newCellBudget();
  const pages = htmls.map((html, index) => {
    const doc = parseHtmlTables(html, budget);
    return { page: index + 1, url: `https://tee.example/seite-${index + 1}.html`, doc, lists: findItemLists(html) };
  });
  listTablesForPages(pages, budget);
  return pages;
}

function output(htmls: string[], query: Parameters<typeof computeTables>[1]): string {
  const result = computeTables(read(htmls), query, { sourceNote: "test" });
  if (!result.ok) throw new Error(result.error);
  return result.output;
}

describe("a grid of product cards", () => {
  it("is one list whose items are the cards, not the grid's rows, the hidden card left out", () => {
    const lists = findItemLists(PAGE_1);
    expect(lists.map((list) => [list.item, list.items.length])).toEqual([["div.row > div.col", 6]]);
  });

  it("reads as a table: one row per card, one column per field the cards repeat", () => {
    const [page] = read([PAGE_1]);
    const table = page!.doc.tables[0]!;
    expect(table.listItem).toBe("div.row > div.col");
    // The link's title repeats the image's alt text on every card and goes; the struck-through old
    // price and the third tag are on one card only.
    expect(table.columns).toEqual(["img.card-img (alt)", "h3.card-title > a", "span.badge", "p.price", "ul.tags > li", "li[2]", "button.btn"]);
    expect(table.rows.map((cells) => cells[3]!.text)).toEqual(["7,90 €", "5,40 €", "9,60 €", "4,80 €", "6,20 €", "11,50 €"]);
    expect(table.rows[2]!.map((cell) => cell.text)).toEqual(["Schwarzer Tee Ostwind", "Schwarzer Tee Ost…", "", "9,60 €", "Schwarztee", "lose", "In den Korb"]);
  });

  it("computes over the cards of every page, the columns chosen over all of them", () => {
    // Page 2 has no badge: on its own it would lack that column, and the pages would not add up.
    const counted = output([PAGE_1, PAGE_2], { column: "price", aggregates: ["count", "sum", "min"] });
    expect(counted).toContain("count = 8");
    expect(counted).toContain("sum(column 4 \"p.price\") = 69,40");
    expect(counted).toContain("min(column 4 \"p.price\") = 4,80 at 1·4 \"Kamillenblüte\"");
    expect(counted).toContain("read: 2 pages, table 1 (a list of repeated \"div.row > div.col\" elements, not a <table>) on each, 8 rows × 7 columns, test");
    const cheap = output([PAGE_1, PAGE_2], { where: [{ column: "price", op: "<", value: 6 }], aggregates: ["count"] });
    expect(cheap.split("\n").slice(0, 2)).toEqual(["where column 4 \"p.price\" < 6 → 3 of 8 rows kept", "count = 3"]);
  });

  it("is not read where the page has a data table of its own", () => {
    const withTable = PAGE_1.replace("<h1>Tee</h1>", "<h1>Tee</h1><table><tr><th>Sorte</th><th>Preis</th></tr><tr><td>Bergminze</td><td>7,90 €</td></tr></table>");
    const [page] = read([withTable]);
    expect(page!.doc.tables.map((table) => [table.columns, table.listItem])).toEqual([[["Sorte", "Preis"], undefined]]);
  });
});

describe("what is not a list of records", () => {
  it("a menu, a sidebar of links and a pager: one field per item", () => {
    const html = "<nav><a href='/'>Start</a><a href='/a'>Tee</a><a href='/b'>Kontakt</a></nav>"
      + "<ul><li><a href='/x'>Kräutertee</a></li><li><a href='/y'>Grüntee</a></li><li><a href='/z'>Früchtetee</a></li></ul>"
      + "<ul class='pager'><li>Seite 1 von 3</li><li><a href='/2'>weiter</a></li></ul>";
    expect(findItemLists(html)).toEqual([]);
  });

  it("a card with a list of its own stays one record, its specs in columns", () => {
    const item = (name: string, price: string, weight: string) =>
      `<li class="product"><h2>${name}</h2><p class="price">${price}</p><dl class="specs"><div><dt>Gewicht</dt><dd>${weight}</dd></div><div><dt>Herkunft</dt><dd>Moosgrund</dd></div></dl></li>`;
    const html = `<ul class="products">${item("Bergminze", "7,90 €", "100 g")}${item("Hagebutte", "5,40 €", "250 g")}${item("Lindenblüte", "5,10 €", "80 g")}</ul>`;
    const lists = findItemLists(html);
    expect(lists.map((list) => [list.item, list.items.length])).toEqual([["ul.products > li.product", 3]]);
    expect(lists[0]!.items[1]!.get("dl.specs>div>dd")).toBe("250 g");
  });
});

describe("bounds", () => {
  it("reads a page nested ten thousand deep without recursion and stops at its depth cap", () => {
    const html = `${"<div>".repeat(10_000)}<p>tief</p>${"</div>".repeat(10_000)}<ul><li><b>a</b><i>1</i></li><li><b>b</b><i>2</i></li></ul>`;
    const started = Date.now();
    expect(findItemLists(html)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("keeps the items read before its element cap, marked as cut", () => {
    const items = Math.ceil(LIST_LIMITS.elements / 3) + 1_000;
    const html = `<ul>${Array.from({ length: items }, (_, i) => `<li><b>Sorte ${i}</b><i>${i},00 €</i></li>`).join("")}</ul>`;
    const [list] = findItemLists(html);
    expect(list!.truncated).toBe(true);
    expect(list!.items.length).toBeLessThan(items);
    expect(list!.items.length).toBeGreaterThan(LIST_LIMITS.elements / 3 - 10);
  });
});
