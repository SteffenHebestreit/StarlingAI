/**
 * An invented tea shop's category pages for the list reader (tools/html-lists.ts): product cards in
 * a Bootstrap-style grid, rows of three columns, no <table> anywhere. Every name and price is made
 * up. Page 1 holds six visible cards and one hidden one, page 2 two cards; together:
 *
 *   Bergminze 7,90 · Hagebutte 5,40 · Schwarzer Tee Ostwind 9,60 (was 12,00) · Kamillenblüte 4,80
 *   Rooibos Abendrot 6,20 · Grüner Tee Nebelhang 11,50 · Lindenblüte 5,10 · Matcha Morgentau 18,90
 *
 * 8 cards, sum 69,40, average 8,675, three under 6 € (Hagebutte, Kamillenblüte, Lindenblüte), the
 * cheapest Kamillenblüte. Two cards on page 1 carry a "Neu" badge, none on page 2.
 */
export interface Card {
  name: string;
  /** The link text, when the shop cuts a long name. */
  shown?: string;
  price: string;
  was?: string;
  badge?: string;
  tags: string[];
  hidden?: boolean;
}

export const PAGE_1_CARDS: Card[] = [
  { name: "Bergminze", price: "7,90 €", badge: "Neu", tags: ["Kräuter", "lose"] },
  { name: "Hagebutte", price: "5,40 €", tags: ["Früchte", "lose"] },
  { name: "Schwarzer Tee Ostwind", shown: "Schwarzer Tee Ost…", price: "9,60 €", was: "12,00 €", tags: ["Schwarztee", "lose", "kräftig"] },
  { name: "Kamillenblüte", price: "4,80 €", badge: "Neu", tags: ["Kräuter", "Beutel"] },
  { name: "Rooibos Abendrot", price: "6,20 €", tags: ["Rooibos", "lose"] },
  { name: "Grüner Tee Nebelhang", shown: "Grüner Tee Nebel…", price: "11,50 €", tags: ["Grüntee", "lose"] },
  { name: "Weißer Tee Wolkenbruch", price: "14,00 €", tags: ["Weißtee", "lose"], hidden: true },
];

export const PAGE_2_CARDS: Card[] = [
  { name: "Lindenblüte", price: "5,10 €", tags: ["Kräuter", "Beutel"] },
  { name: "Matcha Morgentau", price: "18,90 €", tags: ["Grüntee", "Pulver"] },
];

function card(card: Card): string {
  const price = card.was ? `<p class="price"><del>${card.was}</del> ${card.price}</p>` : `<p class="price">${card.price}</p>`;
  return `
      <div class="col col-md-4"${card.hidden ? " hidden" : ""}>
        <article class="card product-${card.name.length}">
          <img class="card-img" src="/bilder/${card.name.length}.jpg" alt="${card.name}">
          <h3 class="card-title"><a href="/tee/${card.name.length}.html" title="${card.name}">${card.shown ?? card.name}</a></h3>
          ${card.badge ? `<span class="badge">${card.badge}</span>` : ""}
          ${price}
          <ul class="tags">${card.tags.map((tag) => `<li>${tag}</li>`).join("")}</ul>
          <button class="btn add">In den Korb</button>
        </article>
      </div>`;
}

/** A category page: header menu, a sidebar of categories, the grid in rows of three, a pager. */
export function shopPage(cards: Card[], page: number, pages: number): string {
  const rows: string[] = [];
  for (let at = 0; at < cards.length; at += 3) rows.push(`    <div class="row">${cards.slice(at, at + 3).map(card).join("")}\n    </div>`);
  return `<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><title>Kräuterkontor Moosgrund – Tee</title><style>.card { padding: 4px }</style></head>
<body>
<header><strong>Kräuterkontor Moosgrund</strong>
  <nav><a href="/">Start</a><a href="/tee/">Tee</a><a href="/zubehoer/">Zubehör</a><a href="/kontakt.html">Kontakt</a></nav>
</header>
<div class="container">
  <aside class="sidebar"><ul class="categories">
    <li><a href="/tee/kraeuter/">Kräutertee</a></li><li><a href="/tee/schwarz/">Schwarztee</a></li>
    <li><a href="/tee/gruen/">Grüntee</a></li><li><a href="/tee/frucht/">Früchtetee</a></li>
  </ul></aside>
  <main>
    <h1>Tee</h1>
    <p class="count"><strong>8</strong> Sorten – Seite ${page} von ${pages}</p>
    <div class="grid">
${rows.join("\n")}
    </div>
    <ul class="pager"><li>Seite ${page} von ${pages}</li>${page < pages ? `<li><a href="seite-${page + 1}.html" rel="next">weiter</a></li>` : ""}</ul>
  </main>
</div>
<footer>Kräuterkontor Moosgrund ist erfunden · <a href="/impressum.html">Impressum</a></footer>
<script>document.querySelectorAll(".card").forEach(function (c) { c.dataset.seen = "1"; });</script>
</body>
</html>`;
}
