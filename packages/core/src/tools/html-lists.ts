/**
 * Lists of repeated elements as tables, for web_table: a shop's product cards, a list of search
 * results, a catalogue grid, read beside a page's own <table>s.
 *
 * Harness lab 2026-12-14 (browser_agent, a three-page shop category of 48 product cards): web_table
 * was called in 10 of 10 runs, once at the second step with all three page URLs, and failed every
 * time with "the page has no <table>". The runs then read the pages by eye, re-read them as the
 * history dropped older pages, and 1 of 10 answered the count, the count under a price and the
 * average right. A grid of cards is a table whose rows are the cards and whose columns are the
 * fields every card repeats; read that way, the values and the arithmetic stay out of the model as
 * they do for a <table> (tools/web-table.ts).
 *
 * Read by structure only, never by words, so it holds for any language and any site:
 *  - a LIST is two or more elements at the same place in the document, the same tag and first class
 *    on the same path from the root (a card's own "featured" or "post-123" class does not split it);
 *  - an ITEM of it is a record when two or more of its fields hold text, a field being an element's
 *    own text, or its title or alt attribute, at one position inside the item;
 *  - an item that is itself a row of records (a grid row of four cards) is a container: its records
 *    are the rows, not it;
 *  - a record's own lists stay inside it: the outermost list of records wins;
 *  - except where most of a list's fields lie in rows of records of three fields or more inside its
 *    items: those items group records (a day's heading over its articles, a page block holding a
 *    release list; a card's label-value pairs and a link's title are two-field details), and the
 *    records are read as a list of their own beside the groups. Outermost-wins alone read a news
 *    ticker's two day sections as two rows with every article a column, and a download page's 277
 *    releases as cells of one page block (probe 2026-12-16 over eleven sites built differently
 *    from the shop); which reading answers the question is the caller's choice, by table;
 *  - no list is read from the page's chrome (nav, header, footer and their ARIA roles: menus,
 *    breadcrumbs, footer links), from running text (a paragraph and what it holds) or from the
 *    document's sections, and a page with data tables of its own does not have them read again as
 *    lists. Lists used to be read only where a page had no data table: an archive page's date
 *    picker (three small calendar tables) hid its list of articles, and every menu came back as a
 *    list of its own.
 * The columns are the fields that at least two items and a quarter of all items have, taken over
 * every page of one call (listTablesForPages), so a last page with fewer cards gets the same
 * columns as the first and the pages add up as the pages of one <table> do.
 *
 * One forward pass over the page (scanHtml, shared with the table parser) builds a tree of at most
 * LIST_LIMITS.elements elements; judging the candidate lists visits at most LIST_LIMITS.visits of
 * them. Page text is data, as in html-tables.ts: every string shown is stripped of control and
 * format characters, and column names are derived from the page's markup, never trusted as more.
 */
import {
  appendDecoded,
  capped,
  cellText,
  displayText,
  hiddenBy,
  scanHtml,
  TABLE_LIMITS,
  type CellBudget,
  type ParsedDocument,
  type ParsedTable,
  type ScannedTag,
  type TableCell,
} from "./html-tables.js";
import { normalizeText } from "./table-numbers.js";

export const LIST_LIMITS = Object.freeze({
  /** Elements one page's tree keeps; a page with more is read as far as this. */
  elements: 100_000,
  /** Nesting the tree keeps; a page nested deeper is read as far as this. */
  depth: 200,
  /** Element visits spent collecting the fields of candidate lists on one page. */
  visits: 2_000_000,
  /** Columns of one list. */
  columns: 40,
  /** Lists one page holds. */
  lists: 20,
  /** A column name, from the page's markup. */
  nameChars: 120,
  /** A class name as one step of a path. */
  classChars: 40,
});

const VOID_ELEMENTS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

/** Opening one of these closes an open element of the listed kinds on top of the stack, as a browser's parser does. */
const CLOSES_ON_TOP: Readonly<Record<string, ReadonlySet<string>>> = {
  li: new Set(["li"]),
  dt: new Set(["dt", "dd"]),
  dd: new Set(["dt", "dd"]),
  option: new Set(["option"]),
  tr: new Set(["tr", "td", "th"]),
  td: new Set(["td", "th"]),
  th: new Set(["td", "th"]),
};

/** Opening one of these closes an open <p>. */
const CLOSES_P = new Set([
  "address", "article", "aside", "blockquote", "div", "dl", "fieldset", "figure", "footer", "form", "h1", "h2", "h3",
  "h4", "h5", "h6", "header", "hr", "main", "nav", "ol", "p", "pre", "section", "table", "ul",
]);

/** Attributes whose text is a field: a link's or a card's full title, an image's description. */
const TEXT_ATTRIBUTES = ["title", "alt"] as const;

/**
 * The page's own chrome, by its HTML and ARIA landmarks: navigation, the site header and footer.
 * A list inside them is a menu, a breadcrumb or footer links, never the page's records.
 */
const CHROME_TAGS: ReadonlySet<string> = new Set(["nav", "header", "footer"]);
const CHROME_ROLES: ReadonlySet<string> = new Set(["navigation", "menu", "menubar", "banner", "contentinfo"]);

/**
 * Elements that are no record however many fields they hold: a paragraph is running text, a section
 * is the document's outline. Repeated, they are prose, not rows. What a paragraph holds (its links,
 * its footnote marks) are words of it and no record either; a list inside a section is still read.
 */
const NEVER_ITEMS: ReadonlySet<string> = new Set(["p", "section"]);

interface Element {
  tag: string;
  /** Tag and first class: "li.product". The grouping key of a list and one step of a field's position. */
  step: string;
  /** Interned id of the path of steps from the root. */
  path: number;
  parent: Element | null;
  children: Element[];
  /** The element's own text runs, not its children's. */
  text: string;
  /** Title and alt attributes that hold text. */
  attrs: Array<[string, string]> | null;
  id: string;
  hidden: boolean;
  /** Inside the page's chrome (CHROME_TAGS, CHROME_ROLES): no list of it is the page's records. */
  chrome: boolean;
  /** A paragraph or inside one (NEVER_ITEMS): running text, never a list's item. */
  prose: boolean;
  /** Text fields in this element and below it (own text, attributes), hidden ones left out. */
  fields: number;
  /** The largest share of `fields` that one row of records directly inside an element here holds. */
  rowMass: number;
  /** As rowMass, counting only records of GROUP_RECORD_FIELDS fields or more. */
  groupMass: number;
}

/**
 * Fields a record needs to make its row a list read beside the items holding it. Two fields are a
 * link and its title, a label and its value: a record's details, never a list of their own.
 */
const GROUP_RECORD_FIELDS = 3;

/** One list found on one page: its items' fields by position, before columns are chosen. */
export interface ItemList {
  /** The items' path from the root, as steps: the same list on another page of the call has the same key. */
  key: string;
  /** The last steps of the path, as the output names the list. */
  item: string;
  /** The id of the element holding the items, when they share one. */
  containerId: string;
  /** Each item's fields: position inside the item → text. */
  items: Array<Map<string, string>>;
  /** Positions in the order they first appear. */
  positions: string[];
  /** The page or the tree was cut: the list may have more items than were read. */
  truncated: boolean;
}

function stepOf(tag: string, attrs: Map<string, string>): string {
  const first = (attrs.get("class") ?? "").split(/\s+/).find((name) => name.length > 0);
  const shown = first ? capped(displayText(first), LIST_LIMITS.classChars) : "";
  return shown ? `${tag}.${shown}` : tag;
}

/**
 * The lists of repeated records on one HTML page. Pure. `skipTables`: the page's <table>s are read
 * as tables, so nothing inside one is a list or a field of one (the caller sets it where the page has
 * a data table; a page laid out in a table keeps its lists).
 */
export function findItemLists(html: string, options: { cut?: boolean; skipTables?: boolean } = {}): ItemList[] {
  const root: Element = { tag: "#root", step: "", path: 0, parent: null, children: [], text: "", attrs: null, id: "", hidden: false, chrome: false, prose: false, fields: 0, rowMass: 0, groupMass: 0 };
  const pathIds = new Map<string, number>();
  const pathSteps: string[] = [""];
  const pathParents: number[] = [-1];
  const members = new Map<number, Element[]>();
  const stack: Element[] = [root];
  let count = 0;
  let full = false;

  const internPath = (parent: number, step: string): number => {
    const key = `${parent}>${step}`;
    let id = pathIds.get(key);
    if (id === undefined) {
      id = pathSteps.length;
      pathIds.set(key, id);
      pathSteps.push(step);
      pathParents.push(parent);
    }
    return id;
  };

  const onText = (raw: string): void => {
    if (full) return;
    const top = stack[stack.length - 1]!;
    if (top === root || top.hidden) return;
    top.text = appendDecoded(top.text, raw);
  };

  const onTag = (tag: ScannedTag): void => {
    if (full) return;
    const { name, end, attrs } = tag;
    if (end) {
      for (let index = stack.length - 1; index > 0; index--) {
        if (stack[index]!.tag === name) {
          stack.length = index;
          return;
        }
      }
      return;
    }
    let top = stack[stack.length - 1]!;
    if (top !== root && top.tag === "p" && CLOSES_P.has(name)) {
      stack.pop();
      top = stack[stack.length - 1]!;
    }
    // "<tr>" after "<td>" closes the cell and then the row: at most two steps.
    for (let step = 0; step < 2 && top !== root && CLOSES_ON_TOP[name]?.has(top.tag); step++) {
      stack.pop();
      top = stack[stack.length - 1]!;
    }
    if (count >= LIST_LIMITS.elements || stack.length > LIST_LIMITS.depth) {
      full = true;
      return;
    }
    count++;
    const step = stepOf(name, attrs);
    const attrTexts: Array<[string, string]> = [];
    for (const attribute of TEXT_ATTRIBUTES) {
      const value = cellText(attrs.get(attribute) ?? "");
      if (value) attrTexts.push([attribute, capped(value, TABLE_LIMITS.cellChars)]);
    }
    const element: Element = {
      tag: name,
      step,
      path: internPath(top.path, step),
      parent: top,
      children: [],
      text: "",
      attrs: attrTexts.length > 0 ? attrTexts : null,
      id: displayText(attrs.get("id") ?? ""),
      // A page whose tables are read as tables (skipTables) does not have them read again as lists.
      hidden: top.hidden || hiddenBy(attrs) || (options.skipTables === true && name === "table"),
      chrome: top.chrome || CHROME_TAGS.has(name) || CHROME_ROLES.has((attrs.get("role") ?? "").trim().toLowerCase()),
      prose: top.prose || name === "p",
      fields: 0,
      rowMass: 0,
      groupMass: 0,
    };
    // A tag between two text runs separates them: "Preis<br>12 €" is "Preis 12 €".
    if (top !== root && top.text) top.text = appendDecoded(top.text, " ");
    top.children.push(element);
    let group = members.get(element.path);
    if (!group) members.set(element.path, (group = []));
    group.push(element);
    if (!VOID_ELEMENTS.has(name)) stack.push(element);
  };

  scanHtml(html, onText, onTag);
  const truncated = Boolean(options.cut) || full;

  countFields(root);

  const accepted = new Set<number>();
  // Accepted lists whose items are groups of records: a day's heading over its articles, a page
  // block holding a release list. Their records are a list of their own, read beside them.
  const groups = new Set<number>();
  const insideAccepted = (path: number): boolean => {
    for (let at = pathParents[path]!; at > 0; at = pathParents[at]!) if (accepted.has(at) && !groups.has(at)) return true;
    return false;
  };
  const pathText = (path: number): string[] => {
    const steps: string[] = [];
    for (let at = path; at > 0; at = pathParents[at]!) steps.push(pathSteps[at]!);
    return steps.reverse();
  };

  const lists: ItemList[] = [];
  let visits = 0;
  // Path ids are handed out in the order paths first appear, so a list is judged before any list
  // inside its items: the outermost list of records is found first and keeps its records' insides.
  for (let path = 1; path < pathSteps.length && lists.length < LIST_LIMITS.lists; path++) {
    const items = (members.get(path) ?? []).filter((element) => !element.hidden && !element.chrome && !element.prose && !NEVER_ITEMS.has(element.tag));
    if (items.length < 2) continue;
    // A record needs two fields; most repeated elements (paragraphs, links, icons) have fewer.
    if (items.filter((item) => item.fields >= 2).length < 2) continue;
    if (insideAccepted(path)) continue;
    // A row of records (a grid row of cards) is a container: its records are the rows.
    if (items.filter((item) => item.rowMass > 0 && item.fields - item.rowMass <= 1).length * 2 > items.length) continue;
    if (visits >= LIST_LIMITS.visits) break;

    const collected = collectFields(items, LIST_LIMITS.visits - visits);
    visits += collected.visits;
    const presence = new Map<string, number>();
    for (const fields of collected.items) for (const position of fields.keys()) presence.set(position, (presence.get(position) ?? 0) + 1);
    const common = [...presence.values()].filter((present) => present >= Math.max(2, Math.ceil(items.length / 4))).length;
    if (common < 2) continue;

    accepted.add(path);
    // Most of the list's fields lie in rows of records inside its items: the items group records
    // (see the header), and both readings are offered; the outer list keeps its place.
    const groupFields = items.reduce((sum, item) => sum + item.groupMass, 0);
    if (groupFields * 2 > items.reduce((sum, item) => sum + item.fields, 0)) groups.add(path);
    const steps = pathText(path);
    const parents = new Set(items.map((item) => item.parent));
    const parent = parents.size === 1 ? items[0]!.parent : null;
    lists.push({
      key: steps.join(">"),
      item: steps.slice(-2).join(" > "),
      containerId: parent?.id ?? "",
      items: collected.items,
      positions: collected.positions,
      truncated: truncated || collected.cut,
    });
  }
  return lists;
}

/** Fills `fields`, `rowMass` and `groupMass` bottom-up, without recursion: a page can nest 200 deep. */
function countFields(root: Element): void {
  const order: Element[] = [];
  const pending: Element[] = [root];
  while (pending.length > 0) {
    const element = pending.pop()!;
    order.push(element);
    for (const child of element.children) pending.push(child);
  }
  for (let index = order.length - 1; index >= 0; index--) {
    const element = order[index]!;
    if (element.hidden) {
      element.fields = 0;
      element.rowMass = 0;
      element.groupMass = 0;
      continue;
    }
    let fields = (cellText(element.text) ? 1 : 0) + (element.attrs?.length ?? 0);
    let rowMass = 0;
    let groupMass = 0;
    const recordsByStep = new Map<string, { records: number; mass: number; rich: number; richMass: number }>();
    for (const child of element.children) {
      fields += child.fields;
      rowMass = Math.max(rowMass, child.rowMass);
      groupMass = Math.max(groupMass, child.groupMass);
      if (child.fields >= 2) {
        const entry = recordsByStep.get(child.step) ?? { records: 0, mass: 0, rich: 0, richMass: 0 };
        entry.records++;
        entry.mass += child.fields;
        if (child.fields >= GROUP_RECORD_FIELDS) {
          entry.rich++;
          entry.richMass += child.fields;
        }
        recordsByStep.set(child.step, entry);
      }
    }
    for (const entry of recordsByStep.values()) {
      if (entry.records >= 2) rowMass = Math.max(rowMass, entry.mass);
      if (entry.rich >= 2) groupMass = Math.max(groupMass, entry.richMass);
    }
    element.groupMass = groupMass;
    element.fields = fields;
    element.rowMass = rowMass;
  }
}

/**
 * Every item's fields by position: the steps from the item down, a step repeated among its siblings
 * numbered from the second ("span.x[2]"), so two fields that share a tag and class stay apart.
 */
function collectFields(items: readonly Element[], visitBudget: number): { items: Array<Map<string, string>>; positions: string[]; visits: number; cut: boolean } {
  const positions: string[] = [];
  const known = new Set<string>();
  const out: Array<Map<string, string>> = [];
  let visits = 0;
  let cut = false;
  const put = (fields: Map<string, string>, position: string, text: string): void => {
    if (!known.has(position)) {
      known.add(position);
      positions.push(position);
    }
    const before = fields.get(position);
    fields.set(position, before ? capped(`${before}; ${text}`, TABLE_LIMITS.cellChars) : text);
  };
  for (const item of items) {
    if (visits >= visitBudget) {
      cut = true;
      break;
    }
    const fields = new Map<string, string>();
    const pending: Array<{ element: Element; position: string }> = [{ element: item, position: "" }];
    while (pending.length > 0) {
      const { element, position } = pending.pop()!;
      visits++;
      if (element.hidden || element.fields === 0) continue;
      const own = cellText(element.text);
      if (own) put(fields, position, own);
      for (const [attribute, value] of element.attrs ?? []) put(fields, `${position}@${attribute}`, value);
      const seen = new Map<string, number>();
      const children: Array<{ element: Element; position: string }> = [];
      for (const child of element.children) {
        const n = (seen.get(child.step) ?? 0) + 1;
        seen.set(child.step, n);
        const step = n > 1 ? `${child.step}[${n}]` : child.step;
        children.push({ element: child, position: position ? `${position}>${step}` : step });
      }
      // Reversed onto the stack, so fields are met in document order.
      for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]!);
    }
    out.push(fields);
  }
  return { items: out, positions, visits, cut };
}

/** A column's name: the shortest end of its position no other column shares, from the page's markup. */
function columnNames(positions: readonly string[]): string[] {
  const split = positions.map((position) => {
    const at = position.lastIndexOf("@");
    const attribute = at >= 0 ? position.slice(at + 1) : "";
    const steps = (at >= 0 ? position.slice(0, at) : position).split(">").filter((step) => step.length > 0);
    return { steps, attribute };
  });
  const suffix = (entry: { steps: string[]; attribute: string }, length: number): string =>
    `${entry.steps.slice(-length).join(" > ")}${entry.attribute ? ` (${entry.attribute})` : ""}`;
  const names = split.map((entry, index) => {
    if (entry.steps.length === 0) return entry.attribute ? `(${entry.attribute})` : "text";
    let length = 1;
    for (; length < entry.steps.length; length++) {
      const mine = suffix(entry, length);
      if (split.every((other, j) => j === index || suffix(other, length) !== mine)) break;
    }
    // A bare tag says little ("a"): name it with the step above it ("h3 > a").
    if (length < entry.steps.length && !/[.[]/.test(entry.steps[entry.steps.length - length]!)) length++;
    return capped(suffix(entry, length), LIST_LIMITS.nameChars);
  });
  const seen = new Map<string, number>();
  return names.map((name) => {
    const key = normalizeText(name);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return n > 1 ? `${name} (${n})` : name;
  });
}

/**
 * Adds the lists of repeated records to every page of one call, as tables after its own <table>s
 * (chooseTable in html-tables.ts takes a page's own tables first when the call names none). A list found on several pages (the same path from the root) gets one set of
 * columns, chosen over the items of all of them, so the pages add up as one table's pages do.
 * `lists` holds findItemLists' answer for each page, in the order of `pages`.
 */
export function listTablesForPages(pages: ReadonlyArray<{ doc: ParsedDocument; lists: readonly ItemList[] }>, budget: CellBudget): void {
  const eligible = pages.filter((page) => page.lists.length > 0);
  const byKey = new Map<string, ItemList[]>();
  for (const page of eligible) {
    for (const list of page.lists) {
      const group = byKey.get(list.key);
      if (group) group.push(list);
      else byKey.set(list.key, [list]);
    }
  }
  const columnsByKey = new Map<string, { positions: string[]; names: string[] }>();
  for (const [key, group] of byKey) {
    const total = group.reduce((sum, list) => sum + list.items.length, 0);
    const presence = new Map<string, number>();
    const order: string[] = [];
    for (const list of group) {
      for (const position of list.positions) if (!presence.has(position)) {
        presence.set(position, 0);
        order.push(position);
      }
      for (const fields of list.items) for (const position of fields.keys()) presence.set(position, (presence.get(position) ?? 0) + 1);
    }
    const least = Math.max(2, Math.ceil(total / 4));
    let positions = order.filter((position) => presence.get(position)! >= least);
    if (positions.length > LIST_LIMITS.columns) {
      const keep = new Set([...positions].sort((a, b) => presence.get(b)! - presence.get(a)!).slice(0, LIST_LIMITS.columns));
      positions = positions.filter((position) => keep.has(position));
    }
    // A column that repeats an earlier one in every item (a card's title as its image's alt text) goes.
    const items = group.flatMap((list) => list.items);
    const normalized = positions.map((position) => items.map((fields) => normalizeText(fields.get(position) ?? "")));
    positions = positions.filter((_, index) => !normalized.slice(0, index).some((earlier) =>
      earlier.every((text, item) => text === normalized[index]![item])));
    if (positions.length < 2) continue;
    columnsByKey.set(key, { positions, names: columnNames(positions) });
  }

  for (const page of eligible) {
    for (const list of page.lists) {
      const columns = columnsByKey.get(list.key);
      if (!columns) continue;
      if (page.doc.tables.length >= TABLE_LIMITS.tablesPerPage) {
        page.doc.tablesNotRead++;
        continue;
      }
      const width = columns.positions.length;
      const rows: TableCell[][] = [];
      let truncated = list.truncated;
      for (const fields of list.items) {
        if (rows.length >= TABLE_LIMITS.rowsPerTable || width > budget.cellsLeft) {
          truncated = true;
          break;
        }
        budget.cellsLeft -= width;
        const cells = columns.positions.map((position) => ({ text: fields.get(position) ?? "", struck: "" }));
        if (cells.some((cell) => cell.text)) rows.push(cells);
      }
      const table: ParsedTable = {
        number: page.doc.tables.length + 1,
        id: list.containerId,
        caption: "",
        columns: columns.names,
        headerSource: "none",
        rows,
        footer: [],
        truncated,
        listItem: list.item,
      };
      page.doc.tables.push(table);
    }
  }
}
