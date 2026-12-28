import { afterEach, describe, expect, it } from "vitest";
import { MailReader, senderOf } from "../channels/mail-reader.js";

/**
 * Anybody can send a mail to the bot, and it is read before anybody knows what is in it. With the parser in
 * the gateway's own process, one of a hundred bytes ended the gateway, and others held it up for minutes.
 */

const readers: MailReader[] = [];
const newReader = (readingMs?: number): MailReader => {
  const reader = new MailReader(readingMs);
  readers.push(reader);
  return reader;
};
const mail = (...lines: string[]): Buffer => Buffer.from(["From: anna@example.com", "Subject: hello", ...lines].join("\r\n"));
const base64 = (type: string, text: string): string[] =>
  [`Content-Type: ${type}; charset=utf-8`, "Content-Transfer-Encoding: base64", "", Buffer.from(text).toString("base64")];
const FILE = ["Content-Type: application/pdf; name=a.pdf", "Content-Disposition: attachment", "", "AAAA"];

afterEach(() => readers.splice(0).forEach((reader) => reader.close()));

describe("the text of a mail", () => {
  it.each([
    ["is read in the letters it was written in",
      mail("Content-Type: text/plain; charset=iso-8859-1", "Content-Transfer-Encoding: quoted-printable", "", "Gr=FC=DFe, wie sp=", "=E4t ist es?"),
      "Grüße, wie spät ist es?"],
    ["is not that of the HTML that says the same, nor that of a file",
      mail('Content-Type: multipart/mixed; boundary="out"', "", "--out", 'Content-Type: multipart/alternative; boundary="in"', "",
        "--in", ...base64("text/plain", "Bitte prüfen"), "--in", ...base64("text/html", "<p>Bitte <b>prüfen</b></p>"), "--in--", "--out", ...FILE, "--out--", ""),
      "Bitte prüfen"],
    ["is that of its HTML when it has no other", mail("Content-Type: text/html", "", "<style>p { color: red }</style><p>Only <b>HTML</b></p>"), "Only HTML"],
    ["is that of its HTML when there is a file beside it, too",
      mail('Content-Type: multipart/mixed; boundary="out"', "", "--out", ...base64("text/html", '<p>Öffne <a href="https://example.com/x">das</a></p>'), "--out", ...FILE, "--out--", ""),
      "Öffne das [https://example.com/x]"],
    ["is empty when it is only a file", mail('Content-Type: multipart/mixed; boundary="out"', "", "--out", ...FILE, "--out--", ""), ""],
  ])("%s", async (_what, source, text) => {
    expect((await newReader().read(source)).text).toBe(text);
  });

  it("comes with what tells an automatic reply from a mail that a program wrote", async () => {
    const reader = newReader();
    expect(await reader.read(mail("Message-ID: <1@example.com>", "", "hello")))
      .toEqual({ text: "hello", subject: "hello", messageId: "<1@example.com>", autoSubmitted: "", isReply: false, isReport: false, date: "" });
    expect(await reader.read(mail("Auto-Submitted: auto-generated", "In-Reply-To: <1@example.com>", "", "I am away")))
      .toMatchObject({ text: "I am away", autoSubmitted: "auto-generated", isReply: true });
    for (const type of ["multipart/report", "MULTIPART/REPORT"]) {
      expect(await reader.read(mail(`Content-Type: ${type}; report-type=delivery-status; boundary="b"`, "", "--b", "", "No such user", "--b--", "")))
        .toMatchObject({ text: "No such user", isReport: true });
    }
    // Some servers send a bounce without a type. The one that delivers it notes who gets it back: nobody.
    expect(await reader.read(mail("Return-Path: <>", "", "No such user"))).toMatchObject({ text: "No such user", isReport: true });
    expect(await reader.read(mail("Return-Path: <anna@example.com>", "", "Return-Path: <>"))).toMatchObject({ isReport: false });
  });

  it("comes with so much of it and of its header as a turn and a reply can use, however much there is", async () => {
    const long = "x".repeat(200_000);
    const source = [`Subject: ${long}`, `Message-ID: <${long}@example.com>`, `Auto-Submitted: ${long}`, `Date: ${long}`, "", long].join("\r\n");
    const { text, subject, messageId, autoSubmitted, date } = await newReader().read(Buffer.from(source));
    expect([text, subject, autoSubmitted, date].map((part) => part.length)).toEqual([120_000, 998, 998, 998]);
    // A part of it would be the name of another mail.
    expect(messageId).toBeUndefined();
  });

  it("comes with the date as the mail says it, in the time zone of its sender", async () => {
    const { date } = await newReader().read(mail("Date: Mon, 21 Dec 2026", "\t17:30:00 -0800 (PST)", "", "hello"));
    expect(date).toBe("Mon, 21 Dec 2026 17:30:00 -0800 (PST)");
  });
});

/**
 * Whose mail it is decides who it is answered as. A stranger could put the address of somebody the bot answers in
 * front of his own, and a mail server that turns forged mails away let that pass, as it took his for the sender.
 */
describe("the sender of a mail", () => {
  const LIMIT = 131_072;
  /** A header with this in its From line. */
  const header = (from: string, before = "", letters: BufferEncoding = "utf8"): Buffer => Buffer.from(`${before}From: ${from}\r\nSubject: hello\r\n\r\n`, letters);

  it.each([
    "anna@example.com",
    "<anna@example.com>",
    "Anna Meier <anna@example.com>",
    "Anna<anna@example.com>  ",
    "Dr. Anna O'Hara-Meier (North) <anna@example.com>",
    "'Anna' <anna@example.com>",
    "anna@example.com (Anna Meier)",
    '"Meier, Anna" <anna@example.com>',
    '"Anna \\"Nan\\" Meier [North: Desk 4; @ work] <3" <anna@example.com>',
    // Its own address as its name, as programs write it that have no other name for it.
    '"anna@example.com" <anna@example.com>',
    "\"'Anna@Example.com'\" <anna@example.com>",
    "=?utf-8?Q?anna=40example.com?= <anna@example.com>",
    // Umlauts and commas, encoded in one part or in two, or as they are.
    "=?iso-8859-1?Q?M=FCller=2C_Anna?= <anna@example.com>",
    "=?UTF-8?B?TcO8bGxlciw=?=\r\n =?UTF-8?B?IEFubmE=?= <anna@example.com>",
    "Anna Müller 😀 <anna@example.com>",
    // Sixty letters of three bytes each.
    `${"\u4e2d".repeat(60)} <anna@example.com>`,
    '"Müller, Anna" <anna@example.com>',
    "\r\n\t\"Anna\r\n Meier\"\r\n <anna@example.com>",
  ])("is the one its From line names: %j", (from) => {
    expect(senderOf(header(from), LIMIT)).toEqual({ address: "anna@example.com" });
  });

  it("is the same when an old program wrote the name in letters of its own", () => {
    expect(senderOf(header('"Müller, Anna" <anna@example.com>', "", "latin1"), LIMIT)).toEqual({ address: "anna@example.com" });
  });

  it.each(["ANNA@Example.COM", "anna.m+bot_1@mail-2.example.com", "anna@xn--mller-kva.example"])("is the address as it stands there: %s", (address) => {
    expect(senderOf(header(`Anna <${address}>`, "Sender: eve@example.net\r\nResent-From: eve@example.net\r\n"), LIMIT)).toEqual({ address });
  });

  it.each([
    ["its From line holds more than one address, or something that looks like one", [
      "anna@example.com <eve@example.net>",
      "anna@example.com, eve@example.net",
      "Anna <anna@example.com>, <eve@example.net>",
      "eve@example.net <anna@example.com>",
      "friends:anna@example.com;, eve@example.net",
      "<@example.net:anna@example.com>",
      '"anna@example.com" <eve@example.net>',
      '"eve@example.net" <anna@example.com>',
      "anna@example.com (eve@example.net)",
      '"Anna (@work)" <anna@example.com>',
      "=?utf-8?Q?anna=40example.com?= <eve@example.net>",
      "=?utf-8?B?ZXZlQGV4YW1wbGU=?= =?utf-8?B?Lm5ldA==?= <anna@example.com>",
      // "eve", "@" and "example.net": programs leave out the blanks between encoded words.
      "=?utf-8?Q?eve?= =?utf-8?Q?=40?= =?utf-8?Q?example.net?= <anna@example.com>",
    ]],
    ["it has more than one From line", [
      "anna@example.com\r\nFrom: eve@example.net",
      "anna@example.com\r\nfrom : eve@example.net",
      "anna@example.com\r\nFrom\r\n : eve@example.net",
      "anna@example.com\r\n\x0bFrom: eve@example.net",
    ]],
    ["not every program reads its From line the same way", [
      "",
      // At these, some of the filters against forged mails find no address.
      "anna@example.com <anna@example.com>",
      "Anna [North] <anna@example.com>",
      'anna@example.com (Anna "Nan")',
      "Anna (North, Desk 4) <anna@example.com>",
      "anna@example.com (@)",
      "Meier, Anna <anna@example.com>",
      "friends: anna@example.com;",
      "eve@example.net@example.com",
      "Anna <anna@example.com",
      "anna@example.com>",
      "anna@example.com.",
      "Anna <anna @ example.com>",
      "Anna < anna@example.com >",
      "(Anna) <anna@example.com>",
      ".Anna <anna@example.com>",
      "Anna <anna@example\r\n .com>",
      "anna(x)@example.com",
      // A K to a program that decodes too much.
      "Anna <anna@boo=E2=84=AA.example.com>",
      "Anna <anna@example.com\0>",
      // Some servers hand out this one in the place of a NUL.
      "Anna\x80 <anna@example.com>",
      "=?utf-8?Q?Anna=00?= <anna@example.com>",
      // In letters unknown here: they spell an address of Eve's.
      "=?utf-7?Q?eve+AEA-example.net?= <anna@example.com>",
      "Anna\x01 <anna@example.com>",
    ]],
    ["the address in its From line has letters outside ASCII, which not every program reads the same way", [
      "Jörg <jörg@example.com>",
      "anna@müller.example",
      // A K that is an ordinary one in small letters, and an A that only looks like one.
      "Anna <anna@boo\u212a.example.com>",
      "Anna <anna@ex\u0430mple.com>",
    ]],
    ["its From line has more than 998 bytes", [
      `"${"a".repeat(1_000)}" <anna@example.com>`,
      // Both have fewer letters than that. One of the filters looks at the first 2,048 bytes only: it found no address
      // there, and let the mail pass.
      `${`${"\u4e2d".repeat(60)}\r\n `.repeat(12)}<anna@example.com>`,
      `anna@example.com (${`${"\u4e2d".repeat(60)}\r\n `.repeat(12)})`,
    ]],
  ])("is nobody when %s", (unclear, lines) => {
    for (const from of lines) expect([from, senderOf(header(from), LIMIT)]).toEqual([from, { unclear, line: expect.stringMatching(/^from ?:?/i) }]);
  });

  // Whoever runs the bot was shown the From line, which has no fault here.
  it.each([
    "From anna@example.com Sat Dec 26 18:00:00 2026",
    "X-Mailer example 1.2",
    "X-Priority : 3",
    "Mime Version: 1.0",
    "(mail.example.net) by mail.example.com; Sat, 26 Dec 2026 18:00:00 +0100",
    "X-Mailer: example 1.2\r",
  ])("is nobody when some programs end its header before the From line, and the line where they do is named: %j", (before) => {
    expect(senderOf(header("Anna Meier <anna@example.com>", `Received: from mail.example.net\r\n${before}\r\n`), LIMIT)).toEqual({
      unclear: "a line before its From line is no proper header field, and some programs end the header there", line: before.replace("\r", "\ufffd"),
    });
  });

  it("is nobody when its From line is missing or not written as one, or was not read to the end", () => {
    expect(senderOf(Buffer.from("From : anna@example.com\r\n\r\n"), LIMIT)).toMatchObject({ unclear: "not every program reads its From line the same way" });
    expect(senderOf(Buffer.from("Subject: hello\r\n\r\n"), LIMIT)).toMatchObject({ unclear: "it has no From line" });
    const long = header("anna@example.com", `To: ${"a@example.com, ".repeat(10_000)}b@example.com\r\n`);
    expect(senderOf(long.subarray(0, LIMIT), LIMIT)).toEqual({ unclear: "its header is longer than 128 KB", line: "" });
    // One that came through several big providers has 20 to 40 KB before it.
    expect(senderOf(header("anna@example.com", `X-Filter: ${"0123456789abcdef".repeat(60)}\r\n`.repeat(100)), LIMIT)).toEqual({ address: "anna@example.com" });
  });

  it("comes, when it is nobody, with a short piece of the line for the log, where a control character shows and does nothing", () => {
    const line = (tab: string, odd: string): string => `From: "Müller,${tab}Anna${odd}[2J" <anna@example.com>, ${"eve@example.net, ".repeat(20)}`;
    const { line: logged } = senderOf(Buffer.from(`${line("\r\n\t", "\x1b")}\r\n\r\n`, "latin1"), LIMIT) as { line: string };
    expect(logged).toBe(line(" ", "\ufffd").slice(0, 200));
  });

  it("is looked for in a moment, whatever fills the header", () => {
    const start = performance.now();
    for (const letters of ["a:\r\n", "\r\n ", "from", "\x80from", "From: a\r\n"]) senderOf(Buffer.from(`From:${letters.repeat(LIMIT)}`.slice(0, LIMIT - 1), "latin1"), LIMIT);
    for (const letters of ['"', "(", "\\", "=?a?Q?", "=?a*b?q?a?= ", "a@", "a."]) senderOf(header(letters.repeat(990 / letters.length)), LIMIT);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("a mail made to do harm", () => {
  it.each([
    // The parser refuses a mail of so many parts, where its caller cannot catch it.
    ["brings the parser down", mail("Content-Type: multipart/mixed; boundary=b", "", `${"--b\r\n\r\n".repeat(2_000)}--b--`), /its reader ended with/],
    ["is never read to its end",
      mail('Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: message/rfc822", "Content-Disposition: inline", "", "--b--", ""), /it was not read within 3 s/],
    ["keeps the parser computing for long",
      mail("Content-Type: text/html", "", `<table>${`<tr>${"<td colspan=9>a</td>".repeat(30)}</tr>`.repeat(8_000)}</table>`), /it was not read within 3 s/],
    ["takes all the memory there is", mail("Content-Type: text/html", "", "<br>".repeat(6_000_000)), /its reader ended with|it was not read within 3 s/],
  ])("is refused when it %s, while the gateway goes on, and the next one is read", async (_what, source, reason) => {
    const reader = newReader(3_000);
    await reader.read(mail("", "before"));
    let last = performance.now();
    let longestPause = 0;
    const watch = setInterval(() => { longestPause = Math.max(longestPause, performance.now() - last); last = performance.now(); }, 5);
    await expect(reader.read(source)).rejects.toThrow(reason);
    clearInterval(watch);
    expect(longestPause).toBeLessThan(500);
    expect((await reader.read(mail("", "after"))).text).toBe("after");
  });

  it.each([
    // As the library reads a mail when it is not told otherwise, the first of them took it a quarter of a minute.
    ["holds a hundred thousand blanks", mail("", `hello${" ".repeat(100_000)}.`), 100_006],
    ["shows one picture four thousand times",
      mail('Content-Type: multipart/related; boundary="b"', "", "--b", "Content-Type: text/html", "", '<img src="cid:x">'.repeat(4_000),
        "--b", "Content-Type: image/png", "Content-ID: <x>", "Content-Transfer-Encoding: base64", "", Buffer.alloc(60_000).toString("base64"), "--b--", ""),
      28_000],
  ])("is read like any other when it only %s", async (_what, source, letters) => {
    expect((await newReader(5_000).read(source)).text).toHaveLength(letters);
  });
});
