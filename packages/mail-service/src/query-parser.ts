import { HTTPException } from "hono/http-exception";

export interface ParsedQuery {
  imapQueries: Array<Record<string, unknown>>;
  mailboxHints: string[];
}

interface TermToken {
  type: "term";
  kind: "body" | "op";
  value: string;
  negated?: boolean;
  op?: string;
}

interface OrToken {
  type: "or";
}

interface ParenToken {
  type: "paren";
  value: "(" | ")";
}

/** A "-" or an operator right before a bracket, or a "-" before a phrase. It is meant for all that is in there. */
interface PrefixToken {
  type: "prefix";
  op?: string;
  negated: boolean;
}

type Token = TermToken | OrToken | ParenToken | PrefixToken;
type AstNode =
  | TermToken
  | { type: "or"; children: AstNode[] }
  | { type: "and"; children: AstNode[] }
  | { type: "not"; child: AstNode }
  | null;

const DAY_MS = 86_400_000;

/** The operators termToImap knows. Any other word with a colon, such as "Re:" or "14:30", is one to look for. */
const OPERATORS = new Set([
  "from", "to", "cc", "bcc", "subject", "body", "after", "newer", "newer_than", "before", "older", "older_than",
  "on", "has", "filename", "is", "in", "label", "folder", "larger", "smaller",
]);

/**
 * Ends a search at a term nobody can read, and says how it is written. Sent on it was a search without a
 * criterion, which the server refuses as if the account could not be searched, or one for every message.
 */
function unreadable(op: string, value: string, how: string): never {
  throw new HTTPException(400, { message: `The search term ${op}:${value || '""'} cannot be read. ${how}` });
}

/** An operator before a bracket counts for every plain word in it: "subject:(invoice OR offer)". */
function withOperator(node: AstNode, op: string | undefined): AstNode {
  if (!op) return node;
  const alone: AstNode = { type: "term", kind: "op", op, value: "" };
  // With an empty bracket it stands there without a word, and is refused as such.
  if (!node) return alone;
  // The scanner takes any word with a colon for an operator. "AW:(offer)" asks for two words, not for "aw:offer".
  if (!OPERATORS.has(op)) return { type: "and", children: [alone, node] };
  if (node.type === "term") {
    if (node.kind === "body") return { ...node, kind: "op", op };
    // "Re:" is none either. It was looked for in the text, and "subject:(Re: Invoice 17)" did not find the mail of
    // that name.
    return OPERATORS.has(node.op ?? "") ? node : { ...node, op, value: `${node.op}:${node.value}` };
  }
  if (node.type === "not") return { ...node, child: withOperator(node.child, op) };
  return { ...node, children: node.children.map((child) => withOperator(child, op)) };
}

/** The folders a mail can be in to match, as the query names them. None when it can be in any. */
function foldersOf(node: AstNode): string[] {
  if (!node || node.type === "not") return [];
  if (node.type === "term") return !node.negated && ["in", "label", "folder"].includes(node.op ?? "") ? [node.value.trim()] : [];
  const named = node.children.map(foldersOf);
  return node.type === "or" && named.some((folders) => folders.length === 0) ? [] : named.flat();
}

/** Whether a mail in the folder at hand can match at all. */
function concerns(node: AstNode, isHere: (folder: string) => boolean): boolean {
  const folders = foldersOf(node);
  return folders.length === 0 || folders.some(isHere);
}

export class GmailQueryParser {
  /**
   * The searches a query asks for, each line one of its own, and the folders it names. With `isHere`, which
   * tells whether a name means the folder at hand, only what is asked of that one: "from:ben OR in:sent" is
   * every mail in the sent folder, but in the inbox only those from Ben. Nothing when it is about others alone.
   */
  static parse(query: string, isHere: (folder: string) => boolean = () => true): ParsedQuery {
    if (!query.trim()) {
      return { imapQueries: [{ all: true }], mailboxHints: [] };
    }

    const lines = query
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line.toUpperCase() !== "OR");
    const mailboxHints: string[] = [];
    const imapQueries: Array<Record<string, unknown>> = [];
    let elsewhere = false;

    for (const line of lines) {
      const tokens = this.tokenize(line);
      const ast = this.buildAst(tokens);
      if (!concerns(ast, isHere)) {
        elsewhere = true;
        continue;
      }
      const named = mailboxHints.length;
      const imapQuery = this.astToImap(ast, mailboxHints, isHere);
      // A line without a criterion adds nothing to the others, unless it names a folder: "in:sent" is all in there.
      if (!imapQuery["all"] || mailboxHints.length > named) {
        imapQueries.push(imapQuery);
      }
    }

    if (imapQueries.length === 0 && !elsewhere) {
      imapQueries.push({ all: true });
    }

    return { imapQueries, mailboxHints };
  }

  private static tokenize(query: string): Token[] {
    const tokens: Token[] = [];
    let index = 0;

    while (index < query.length) {
      if (/\s/.test(query[index] ?? "")) {
        index += 1;
        continue;
      }

      if (query[index] === "(" || query[index] === ")") {
        tokens.push({ type: "paren", value: query[index] as "(" | ")" });
        index += 1;
        continue;
      }

      if (query[index] === '"') {
        const end = query.indexOf('"', index + 1);
        const value = end === -1 ? query.slice(index + 1) : query.slice(index + 1, end);
        tokens.push({ type: "term", kind: "body", value });
        index = end === -1 ? query.length : end + 1;
        continue;
      }

      let word = "";
      while (index < query.length && !/[\s()"]/.test(query[index] ?? "")) {
        word += query[index];
        index += 1;
      }

      const upper = word.toUpperCase();
      if (upper === "OR") {
        tokens.push({ type: "or" });
        continue;
      }
      if (upper === "AND") {
        continue;
      }

      const negated = word.startsWith("-");
      const clean = negated ? word.slice(1) : word;
      // The scanner ends the word before a bracket or a phrase, so a "-" for the whole of it stands here alone.
      // It was dropped like any other lone "-", and the search found just the mails that were to be left out.
      if (clean === "") {
        if (query[index] === "(" || query[index] === '"') tokens.push({ type: "prefix", negated });
        continue;
      }
      const colonIndex = clean.indexOf(":");

      if (colonIndex > 0) {
        const op = clean.slice(0, colonIndex).toLowerCase();
        let value = clean.slice(colonIndex + 1);
        if (value === "" && query[index] === "(") {
          tokens.push({ type: "prefix", op, negated });
          continue;
        }
        // The word scanner above stops at `"`, so `subject:"two words"` reaches
        // here as op="subject" with an EMPTY value, and the phrase is still
        // unread — it would then be tokenized as an unrelated body term, turning
        // the query into `subject:"" AND body:"two words"` and matching nothing.
        // (The previous recovery here tested value.startsWith('"'), which the
        // scanner makes unreachable.) Consume the phrase as this operator's value.
        if (value === "" && query[index] === '"') {
          const end = query.indexOf('"', index + 1);
          value = end === -1 ? query.slice(index + 1) : query.slice(index + 1, end);
          index = end === -1 ? query.length : end + 1;
        }
        tokens.push({ type: "term", kind: "op", op, value, negated });
        continue;
      }

      tokens.push({ type: "term", kind: "body", value: clean, negated });
    }

    return tokens;
  }

  private static buildAst(tokens: Token[]): AstNode {
    let position = 0;

    const peek = () => tokens[position];
    const advance = () => tokens[position++];

    const parseOr = (): AstNode => {
      const left = parseAnd();
      const items: AstNode[] = left ? [left] : [];

      while (position < tokens.length) {
        const token = peek();
        if (token?.type !== "or") break;
        advance();
        const right = parseAnd();
        if (right) items.push(right);
      }

      if (items.length === 0) return null;
      if (items.length === 1) return items[0] ?? null;
      return { type: "or", children: items as AstNode[] };
    };

    const parseAnd = (): AstNode => {
      const items: AstNode[] = [];
      while (position < tokens.length) {
        const token = peek();
        if (!token) break;
        if (token.type === "or") break;
        if (token.type === "paren" && token.value === ")") break;
        const atom = parseAtom();
        if (atom) items.push(atom);
      }

      if (items.length === 0) return null;
      if (items.length === 1) return items[0] ?? null;
      return { type: "and", children: items };
    };

    const parseAtom = (): AstNode => {
      const token = peek();
      if (!token) return null;
      if (token.type === "paren" && token.value === "(") {
        advance();
        const inner = parseOr();
        const nextToken = peek();
        if (nextToken?.type === "paren" && nextToken.value === ")") {
          advance();
        }
        return inner;
      }
      if (token.type === "term") {
        advance();
        return token;
      }
      if (token.type === "prefix") {
        advance();
        const inner = withOperator(parseAtom(), token.op);
        return token.negated ? { type: "not", child: inner } : inner;
      }
      advance();
      return null;
    };

    return parseOr();
  }

  private static astToImap(node: AstNode, mailboxHints: string[], isHere: (folder: string) => boolean): Record<string, unknown> {
    if (!node) return { all: true };
    if (node.type === "term") return this.termToImap(node, mailboxHints) ?? { all: true };
    if (node.type === "not") {
      // A folder to be left out is none to look into, and what is in another one need not be left out of this.
      const inner = concerns(node.child, isHere) ? this.astToImap(node.child, [], isHere) : { all: true };
      return inner["all"] ? { all: true } : { not: inner };
    }
    if (node.type === "or") {
      const children = node.children.filter((child) => concerns(child, isHere)).map((child) => this.astToImap(child, mailboxHints, isHere));
      // One without a criterion finds every mail, so the others add none. Sent as "OR ALL ALL" behind a "-", the
      // folders of -(in:trash OR in:spam) would leave out everything.
      if (children.length === 0 || children.some((child) => child["all"])) return { all: true };
      if (children.length === 1) return children[0] ?? { all: true };
      return { or: children };
    }
    // The name of a folder is no criterion and says nothing about the others: "in:sent from:anna" was a search
    // for every message.
    const children = node.children.map((child) => this.astToImap(child, mailboxHints, isHere)).filter((child) => !child["all"]);
    if (children.length === 0) return { all: true };
    if (children.length === 1) return children[0] ?? { all: true };
    return this.mergeAndCriteria(children);
  }

  private static termToImap(term: TermToken, mailboxHints: string[]): Record<string, unknown> | null {
    if (term.kind === "body") {
      if (!term.value.trim()) return null;
      const criterion = { body: term.value };
      return term.negated ? { not: criterion } : criterion;
    }

    const op = term.op ?? "";
    const value = term.value;
    const words = (): string => value.trim() || unreadable(op, value, `Write what to look for right behind the colon, as in ${op}:word or ${op}:"two words".`);
    let criterion: Record<string, unknown>;

    switch (op) {
      case "from":
      case "to":
      case "cc":
      case "bcc":
      case "subject":
      case "body":
        criterion = { [op]: words() };
        break;
      case "after":
      case "newer":
      case "newer_than":
        criterion = this.received("since", this.parseDate(op, value));
        break;
      case "before":
      case "older":
      case "older_than":
        criterion = this.received("before", this.parseDate(op, value));
        break;
      case "on":
        criterion = { on: this.parseDate(op, value) };
        break;
      case "has":
        if (!/^attachments?$/i.test(value)) unreadable(op, value, "Only has:attachment is known here.");
        criterion = { header: { "content-type": "multipart" } };
        break;
      case "filename":
        criterion = { body: words() };
        break;
      case "is":
        if (/^un(?:read|seen)$/i.test(value)) criterion = { seen: false };
        else if (/^(?:read|seen)$/i.test(value)) criterion = { seen: true };
        else if (/^(?:starred|flagged)$/i.test(value)) criterion = { flagged: true };
        else unreadable(op, value, "Only is:unread, is:read and is:starred are known here.");
        break;
      case "in":
      case "label":
      case "folder": {
        const folder = words();
        // One to be left out is none to look into.
        if (!term.negated) mailboxHints.push(folder);
        return null;
      }
      case "larger":
      case "smaller":
        criterion = { [op]: this.parseSize(op, value) };
        break;
      default:
        criterion = { body: `${op}:${value}` };
        break;
    }

    return term.negated ? { not: criterion } : criterion;
  }

  private static mergeAndCriteria(criteria: Record<string, unknown>[]): Record<string, unknown> {
    const keyCount: Record<string, number> = {};
    for (const criterion of criteria) {
      for (const key of Object.keys(criterion)) {
        keyCount[key] = (keyCount[key] ?? 0) + 1;
      }
    }

    const hasConflict = Object.values(keyCount).some((count) => count > 1);
    if (!hasConflict) {
      return Object.assign({}, ...criteria);
    }

    // imapflow has no AND operator and a plain object cannot carry duplicate keys,
    // so colliding same-key criteria (a multi-word body search, or two from:/subject:
    // terms) previously kept only the FIRST value per key and silently dropped the
    // rest → the search returned the wrong emails. Express A AND B AND … via
    // De Morgan — NOT( NOT A OR NOT B OR … ) — using imapflow's supported not/or.
    return { not: { or: criteria.map((criterion) => ({ not: criterion })) } };
  }

  /**
   * What came since a day, or before it. On a server that offers WITHIN the library asks for either in seconds
   * back from now, and the server refuses zero of them: a search up to tomorrow ended in an error. So a day
   * that lies ahead is asked for by its date. No mail is from a later one, but some can be from the day itself:
   * on a server east of Greenwich it begins while by UTC it still lies ahead.
   */
  private static received(side: "since" | "before", day: Date): Record<string, unknown> {
    if (Date.now() - day.getTime() >= 1000) return { [side]: day };
    const ahead = { on: new Date(Math.ceil(day.getTime() / DAY_MS) * DAY_MS) };
    return side === "since" ? ahead : { not: ahead };
  }

  private static parseDate(op: string, value: string): Date {
    // Gmail relative durations: newer_than:7d / older_than:1m / older_than:1y, and weeks beside them.
    // `new Date("7d")` is an Invalid Date, which corrupts the IMAP SINCE/BEFORE
    // criterion — compute now minus the duration instead.
    const relative = value.match(/^(\d+)([dwmy])$/i);
    if (relative) {
      const amount = Number.parseInt(relative[1] ?? "0", 10);
      const unit = (relative[2] ?? "d").toLowerCase();
      // "0d" is a second ago, no day that lies ahead.
      const date = new Date(Date.now() - 1000);
      if (unit === "d") date.setDate(date.getDate() - amount);
      else if (unit === "w") date.setDate(date.getDate() - 7 * amount);
      else if (unit === "m") date.setMonth(date.getMonth() - amount); // Gmail: months, not minutes
      else date.setFullYear(date.getFullYear() - amount); // "y": years
      if (!Number.isNaN(date.getTime())) return date;
    }
    // JavaScript reads a date without its year as one of 2001, and 12.11.2026 as the 11th of December. With the
    // year first and dots the day is plain, but would begin by the service's own clock, not by UTC.
    if (/\d{4}/.test(value) && !/^\d{1,2}\.\d{1,2}\./.test(value)) {
      const dashed = value.replace(/\//g, "-").replace(/^(\d{4})\.(\d{1,2})\./, "$1-$2-");
      const date = [dashed, value].map((one) => new Date(one)).find((one) => !Number.isNaN(one.getTime()));
      if (date) return date;
    }
    return unreadable(op, value, "Write a day as after:2026/12/24, or a time back from today as newer_than:7d, with d, w, m or y for days, weeks, months or years.");
  }

  private static parseSize(op: string, value: string): number {
    const [, amount = "0", unit = ""] = value.match(/^(\d+(?:\.\d+)?)\s*([kmg]?)i?b?$/i) ?? [];
    const bytes = Math.round(Number.parseFloat(amount) * 1024 ** ["", "k", "m", "g"].indexOf(unit.toLowerCase()));
    return bytes || unreadable(op, value, `Write a size as ${op}:5M, with K, M or G.`);
  }
}