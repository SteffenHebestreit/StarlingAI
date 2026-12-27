import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { GmailQueryParser } from "../query-parser.js";

/**
 * Round 7 (July 2026 review): the AND-merge dropped all-but-first same-key criterion
 * (wrong emails returned), and Gmail relative dates parsed to Invalid Date.
 */
describe("GmailQueryParser AND-merge (MAIL-1)", () => {
  it("ANDs two body terms via De Morgan instead of dropping the second", () => {
    const q = GmailQueryParser.parse("invoice payment").imapQueries[0]!;
    // NOT( NOT invoice OR NOT payment ) === invoice AND payment
    expect(q).toEqual({ not: { or: [{ not: { body: "invoice" } }, { not: { body: "payment" } }] } });
  });

  it("still merges distinct-key criteria as an implicit-AND object", () => {
    const q = GmailQueryParser.parse("from:alice@example.com subject:hello").imapQueries[0]!;
    // No key collision → plain object merge (imapflow ANDs top-level keys).
    expect(q["from"]).toBe("alice@example.com");
    expect(String(q["subject"] ?? "")).toContain("hello");
    expect(q["not"]).toBeUndefined();
  });
});

describe("GmailQueryParser relative dates (MAIL-2)", () => {
  it("parses newer_than:7d into a valid SINCE date ~7 days ago", () => {
    const q = GmailQueryParser.parse("newer_than:7d").imapQueries[0]!;
    const since = q["since"] as Date | undefined;
    expect(since).toBeInstanceOf(Date);
    expect(Number.isNaN(since!.getTime())).toBe(false);
    const ageDays = (Date.now() - since!.getTime()) / 86_400_000;
    expect(ageDays).toBeGreaterThan(6.5);
    expect(ageDays).toBeLessThan(7.5);
  });

  it("parses older_than:1m into a valid BEFORE date (months, not minutes)", () => {
    const q = GmailQueryParser.parse("older_than:1m").imapQueries[0]!;
    const before = q["before"] as Date | undefined;
    expect(before).toBeInstanceOf(Date);
    expect(Number.isNaN(before!.getTime())).toBe(false);
    const ageDays = (Date.now() - before!.getTime()) / 86_400_000;
    expect(ageDays).toBeGreaterThan(25); // ~1 month back
  });
});

describe("GmailQueryParser dates", () => {
  const since = (query: string): Date => GmailQueryParser.parse(query).imapQueries[0]!["since"] as Date;

  it("reads a week as seven days", () => {
    expect(Math.round((Date.now() - since("newer_than:2w").getTime()) / 86_400_000)).toBe(14);
  });

  it.each(["2026/12/24", "2026-12-24", "12/24/2026"])("reads %s as the 24th of December", (day) => {
    expect([since(`after:${day}`).getMonth(), since(`after:${day}`).getDate()]).toEqual([11, 24]);
  });

  // Taken for a German date, whose dots follow the day and the month, it was refused.
  it("reads a day with the year first and dots like the one with slashes", () => {
    expect(since("after:2026.12.24")).toEqual(since("after:2026/12/24"));
  });

  // As an Invalid Date each made a search without a criterion, or JavaScript read it as another day: "7" as one
  // of July 2001, "Dec 24" as one of 2001, "12.11.2026" as the 11th of December.
  it.each(["newer_than:24h", "newer_than:7", "after:today", "on:24.12.2026", "after:12.11.2026", 'before:"Dec 24"', "older_than:"])(
    "refuses %s and says how a date is written", (query) => {
      expect(() => GmailQueryParser.parse(query)).toThrow(expect.objectContaining({ status: 400, message: expect.stringMatching(/cannot be read\. Write a day as after:2026\/12\/24/) }));
    });
});

// Where the server offers WITHIN, the library asks for "since" and "before" in seconds back from now, which for a day
// ahead are none: the server refused the whole search, so nobody could ask for the mails of today or of this month.
describe("GmailQueryParser days that lie ahead", () => {
  beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-12-26T19:00:00Z") }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ["after:2026/12/26 before:2026/12/27", { since: new Date("2026-12-26"), not: { on: new Date("2026-12-27") } }],
    ["before:2027/01/01", { not: { on: new Date("2027-01-01") } }],
    // Not nothing at all: on a server east of Greenwich that day may have begun.
    ["after:2026/12/27", { on: new Date("2026-12-27") }],
    // Later today, so the mails of today came before it.
    ["before:2026-12-26T23:00Z", { not: { on: new Date("2026-12-27") } }],
    ["older_than:0d", { before: new Date("2026-12-26T18:59:59Z") }],
  ])("asks for %s in a way such a server takes", (query, imapQuery) => {
    expect(GmailQueryParser.parse(query).imapQueries).toEqual([imapQuery]);
  });
});

describe("GmailQueryParser brackets and phrases", () => {
  // The "-" was dropped as a word of its own, and the search found just what was to be left out.
  it.each([
    ["is:unread -(from:newsletter OR from:shop)", { seen: false, not: { or: [{ from: "newsletter" }, { from: "shop" }] } }],
    ['from:anna -"out of office"', { from: "anna", not: { body: "out of office" } }],
    ["-(from:anna subject:offer)", { not: { from: "anna", subject: "offer" } }],
    // Of folders alone it leaves out nothing, and none of them is one to look into.
    ["from:anna -(in:trash OR in:spam)", { from: "anna" }],
  ])("%s leaves out all that is in there", (query, imapQuery) => {
    expect(GmailQueryParser.parse(query)).toEqual({ imapQueries: [imapQuery], mailboxHints: [] });
  });

  // The operator was refused as one without a word.
  it.each([
    ["subject:(invoice OR offer)", { or: [{ subject: "invoice" }, { subject: "offer" }] }],
    ["from:(anna@example.com)", { from: "anna@example.com" }],
    ['-subject:("out of office" OR news)', { not: { or: [{ subject: "out of office" }, { subject: "news" }] } }],
    // Another operator in there keeps its own words, and a lone dash is no word.
    ["subject:(invoice - from:anna -(is:read))", { subject: "invoice", from: "anna", not: { seen: true } }],
    ['subject:(invoice -"out of office")', { subject: "invoice", not: { subject: "out of office" } }],
    // "Re:" and "14:30" are no operators. They were looked for in the text, and the mail of that name was not found.
    ["subject:(Re: invoice)", { not: { or: [{ not: { subject: "re:" } }, { not: { subject: "invoice" } }] } }],
    ["-subject:(AW: OR 14:30)", { not: { or: [{ subject: "aw:" }, { subject: "14:30" }] } }],
  ])("%s counts for every word in there", (query, imapQuery) => {
    expect(GmailQueryParser.parse(query).imapQueries).toEqual([imapQuery]);
  });

  // One the list of operators lacks would be looked for in the subject, such as "cc:anna".
  it("leaves every other operator in there as it is", () => {
    const words = ["from", "to", "cc", "bcc", "subject", "body", "filename", "in", "label", "folder"].map((op) => `${op}:anna`);
    const days = ["after", "newer", "newer_than", "before", "older", "older_than", "on"].map((op) => `${op}:2026/12/24`);
    const terms = [...words, ...days, "is:unread", "has:attachment", "larger:5M", "smaller:5M"];
    expect(terms.map((term) => GmailQueryParser.parse(`subject:(${term})`))).toEqual(terms.map((term) => GmailQueryParser.parse(term)));
  });

  // As an operator the word before the bracket was put before each one in there, and "aw:offer" is in no mail.
  it.each([
    ["AW:(offer OR bill)", { body: "aw:", or: [{ body: "offer" }, { body: "bill" }] }],
    ["-AW:(from:anna)", { not: { body: "aw:", from: "anna" } }],
    ["subject:(AW:(offer OR bill))", { subject: "aw:", or: [{ subject: "offer" }, { subject: "bill" }] }],
  ])("%s asks for the word before the bracket too", (query, imapQuery) => {
    expect(GmailQueryParser.parse(query).imapQueries).toEqual([imapQuery]);
  });
});

describe("GmailQueryParser folders", () => {
  // "in:" was read as "every message", and one criterion that says so dropped all the others.
  it.each([
    ["in:sent from:anna", { from: "anna" }, ["sent"]],
    ["is:unread in:inbox", { seen: false }, ["inbox"]],
    ["(in:Work OR in:Home) is:unread", { seen: false }, ["Work", "Home"]],
    ["in:sent", { all: true }, ["sent"]],
    // One to be left out was searched as well.
    ["-in:trash is:unread", { seen: false }, []],
  ])("%s keeps what else is asked for", (query, imapQuery, mailboxHints) => {
    expect(GmailQueryParser.parse(query)).toEqual({ imapQueries: [imapQuery], mailboxHints });
  });

  // A name was taken for the whole query, whichever alternative it stood in.
  it.each([
    ["from:ben OR (in:sent to:ben)", [{ from: "ben" }], [{ or: [{ from: "ben" }, { to: "ben" }] }]],
    ["from:ben OR in:sent", [{ from: "ben" }], [{ all: true }]],
    ["from:ben\nin:sent", [{ from: "ben" }], [{ from: "ben" }, { all: true }]],
    ["in:sent to:ben", [], [{ to: "ben" }]],
    ["from:ben -(in:sent to:anna)", [{ from: "ben" }], [{ from: "ben", not: { to: "anna" } }]],
    // One to be left out is not named as the one to look into.
    ["from:ben -in:trash", [{ from: "ben" }], [{ from: "ben" }]],
  ])("%j asks the inbox and the sent folder each for its own", (query, ofInbox, ofSent) => {
    const asked = (folder: string) => GmailQueryParser.parse(query, (name) => name === folder).imapQueries;
    expect([asked("inbox"), asked("sent")]).toEqual([ofInbox, ofSent]);
  });
});

describe("GmailQueryParser terms nobody can read", () => {
  it.each([
    ["larger:abc", "larger:abc", /Write a size as larger:5M/],
    ["smaller:0", "smaller:0", /Write a size as smaller:5M/],
    ["from: anna", 'from:""', /right behind the colon, as in from:word/],
    ['subject:"" is:unread', 'subject:""', /as in subject:word or subject:"two words"/],
    ["in:", 'in:""', /right behind the colon/],
    ["from:(anna) subject:( )", 'subject:""', /as in subject:word or subject:"two words"/],
    ["is:important", "is:important", /Only is:unread, is:read and is:starred are known/],
    ["has:link from:anna", "has:link", /Only has:attachment is known/],
  ])("refuses %s and says how it is written", (query, term, how) => {
    expect(() => GmailQueryParser.parse(query)).toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining(`The search term ${term} cannot be read.`) }));
    expect(() => GmailQueryParser.parse(query)).toThrow(how);
  });

  it.each([
    ["larger:5M", { larger: 5 * 1024 * 1024 }],
    ["smaller:1.5kb", { smaller: 1536 }],
    ["larger:2GiB", { larger: 2 * 1024 ** 3 }],
    ["larger:100", { larger: 100 }],
    ["IS:Unread", { seen: false }],
    ["has:attachments", { header: { "content-type": "multipart" } }],
    ['"" is:unread', { seen: false }],
    // A word with a colon in it is no operator.
    ["AW:", { body: "aw:" }],
  ])("reads %s", (query, imapQuery) => {
    expect(GmailQueryParser.parse(query).imapQueries).toEqual([imapQuery]);
  });
});

describe("quoted operator values", () => {
  it("keeps a quoted multi-word phrase as the operator's value", () => {
    // The word scanner stops at the quote, so this used to parse as
    // subject:"" AND body:"SMTP verification" and match nothing.
    const { imapQueries } = GmailQueryParser.parse('subject:"SMTP verification"');
    expect(imapQueries).toHaveLength(1);
    // The whole phrase must land on the subject criterion — not split into an
    // empty subject plus a stray body term.
    expect(imapQueries[0]).toEqual({ subject: "SMTP verification" });
  });

  it("still handles the single-word operator form", () => {
    const { imapQueries } = GmailQueryParser.parse("subject:StarlingAI");
    expect(JSON.stringify(imapQueries[0])).toContain("StarlingAI");
  });
});
