/**
 * Reads the text of a mail, in a process of its own.
 *
 * Anybody can send a mail, and the parser is not made for one that is meant to do harm. Some mails of a few
 * hundred bytes it never comes back from, at some it throws where nobody can catch it, and for some it takes
 * minutes, or all the memory there is. In the gateway's own process each of them held up or ended the whole
 * gateway, at every start anew. A thread is no protection: out of memory, it can take the process along.
 */
import { isUtf8 } from "node:buffer";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";

/** What a mail says. How long that is, its sender decides: so there is a limit to each part. */
export interface MailText {
  /** The text of the mail, or that of its HTML where it has no other. Empty without either. */
  text: string;
  /** Empty without one. */
  subject: string;
  /** What a reply names the mail by. Too long a one is left out, as a part of it would name another mail. */
  messageId?: string;
  /** What the mail says of itself in "Auto-Submitted" (RFC 3834), if it does. */
  autoSubmitted: string;
  /** It names a mail that it answers. */
  isReply: boolean;
  /**
   * It is a mail server's report about another mail or a receipt (RFC 6522), or a mail with nobody to return it
   * to, as every bounce is.
   */
  isReport: boolean;
  /** When it was sent, as it says itself, in the sender's time zone. */
  date: string;
}

/** An ordinary mail takes a few milliseconds, one of many megabytes a second or two. */
const READING_MS = 20_000;

/**
 * Letters handed on of a text. A turn refuses more than 100,000 (guardrails.maxInputLength), so it never takes
 * half a mail for a whole one.
 */
const TEXT_LIMIT = 120_000;

/** Letters handed on of a field in the header, such as the subject. A line there may have no more (RFC 5322). */
const LINE_LIMIT = 998;

/** What the process does: it gets the source of a mail and answers with a MailText. */
const READER = `
const { simpleParser } = require(process.argv[1]);
// Else the library makes HTML of every text too, and writes the pictures of a mail into its HTML as letters.
const options = { skipTextToHtml: true, skipImageLinks: true };
process.on("message", async (source) => {
  const mail = await simpleParser(source, options);
  let text = (mail.text || "").trim();
  if (!text && mail.html) {
    // It makes text of an HTML that is the whole mail, but of none that comes with a file.
    const page = "Content-Type: text/html; charset=utf-8\\r\\n\\r\\n" + mail.html;
    text = ((await simpleParser(page, options)).text || "").trim();
  }
  const { line = "" } = mail.headerLines.find(({ key }) => key === "date") || {};
  const type = (mail.headers.get("content-type") || {}).value;
  const short = (value) => String(value || "").slice(0, ${LINE_LIMIT});
  process.send({
    text: text.slice(0, ${TEXT_LIMIT}),
    subject: short(mail.subject),
    messageId: short(mail.messageId) === mail.messageId ? mail.messageId : undefined,
    autoSubmitted: short(mail.headers.get("auto-submitted")),
    isReply: mail.headers.has("in-reply-to"),
    // A type means the same in capitals, and some servers send a bounce without any. The return path is noted by
    // the server that delivers a mail, and is empty for a bounce.
    isReport: String(type).toLowerCase() === "multipart/report"
      || mail.headerLines.some(({ key, line }) => key === "return-path" && /:\\s*<>\\s*$/.test(line)),
    date: short(line.slice(line.indexOf(":") + 1).replace(/\\s+/g, " ").trim()),
  });
});`;

/** Reads one mail after the other. The process is started for the first of them and kept until close(). */
export class MailReader {
  private readonly library: string;
  private process: ChildProcess | null = null;

  /** Throws when the parser is not installed. */
  constructor(private readonly readingMs = READING_MS) {
    this.library = createRequire(import.meta.url).resolve("mailparser");
  }

  /** Rejects for a mail that cannot be read. */
  async read(source: Buffer): Promise<MailText> {
    const reader = this.process ??= this.startProcess();
    const answer = once(reader, "message", { signal: AbortSignal.timeout(this.readingMs) });
    reader.send(source);
    try {
      return (await answer as [MailText])[0];
    } catch (err) {
      // It is gone, or still busy with a mail it will not finish. The next mail gets a new one.
      this.close();
      throw err instanceof Error && err.name === "AbortError" ? new Error(`it was not read within ${this.readingMs / 1_000} s`) : err;
    }
  }

  close(): void {
    this.process?.kill();
    this.process = null;
  }

  private startProcess(): ChildProcess {
    // It reads what strangers write, so it gets none of the gateway's variables, which hold its keys.
    const reader = spawn(process.execPath, ["--max-old-space-size=512", "-e", READER, this.library], {
      stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced", env: {}, windowsHide: true,
    });
    // read() hears it while it waits. An error that nobody hears would end the gateway after all.
    reader.on("error", () => undefined);
    reader.once("exit", (code, signal) => {
      if (this.process === reader) this.process = null;
      reader.emit("error", new Error(`its reader ended with ${signal ?? `code ${code}`}`));
    });
    return reader;
  }
}

/** The address a mail is from; or why that is not certain, and the line that is the reason. */
export type MailSender = { address: string } | { unclear: string; line: string };

/**
 * The fields of a header before its From line. A line there that is neither a field nor the rest of one ends them,
 * and is not let through: some programs take it for the end of the header.
 */
const FIELDS = /^(?:(?!from:)[!-9;-~]+:[^\r\n]*\n(?:[ \t][^\r\n]*\n)*)*/i;

/**
 * "Anna Meier <address>", "address (Anna Meier)" or the address alone, as RFC 5322 has it, with letters of any
 * language in the name. What needs quotes there does not stand without them, nor a quote, a comma or an "@" in a
 * comment: at one of these, some of the filters against forged mails find no address at all, and let the mail pass.
 */
const ATOM = "[\\w!#$%&'*+/=?^`{|}~-]+";
const ADDRESS = `${ATOM}(?:\\.${ATOM})*@[\\w-]+(?:\\.[\\w-]+)*`;
const COMMENT = "\\([^()<>\\\\\"@,]*\\)";
const NAME = `(?![ \\t]*[.(])(?:[^"()<>[\\]@,;:\\\\]|"(?:[^"\\\\]|\\\\.)*"|${COMMENT})*`;
const FROM_LINE = new RegExp(`^From:(?:${NAME}<(${ADDRESS})>|[ \\t]*(${ADDRESS}))(?:[ \\t]+${COMMENT})?[ \\t]*$`, "i");

/**
 * Who sent a mail, going by its header, of which up to `limit` bytes were read.
 *
 * Anybody can write anything into a From line. A mail server that turns forged mails away (DMARC) reads an address
 * in it and lets the mail pass if that one is truly the sender's own. Of "anna@example.com <eve@example.net>" it
 * took the second, and the channel the first: so a stranger got in as somebody the bot answers. Programs differ on
 * many such lines. Some take the first address and some the last, even in a quoted name or a comment, some look
 * only after they have decoded the name, and some do not see the line at all. So a mail has a sender only when its
 * header leaves no choice: one From line, as mail programs write it, and one address in it.
 */
export function senderOf(header: Buffer, limit: number): MailSender {
  // There could be another From line in the part that was not read.
  if (header.length >= limit) return { unclear: `its header is longer than ${limit / 1024} KB`, line: "" };
  const text = header.toString("latin1").replace(/\r\n/g, "\n");
  // With those that only some programs take for one, such as "From :".
  const fromLines = /^(?![ \t])[^!-~\r\n]*from[^!-~\r\n]*(?::|$)/gim;
  const start = fromLines.exec(text);
  if (!start) return { unclear: "it has no From line", line: "" };
  const { line, size } = lineAt(text, start.index);
  const unclear = (why: string, about = line): MailSender =>
    ({ unclear: why, line: about.slice(0, 200).replace(/\t/g, " ").replace(/[^ -~\xa0-\uffff]/g, "\ufffd") });
  if (fromLines.test(text)) return unclear("it has more than one From line");
  // In bytes, as a letter can take four of them: OpenDMARC looks at the first 2,048 only, and lets a mail pass when
  // it finds no address there.
  if (size > LINE_LIMIT) return unclear(`its From line has more than ${LINE_LIMIT} bytes`);

  // Outlook puts an address that is its own name into single quotes.
  const all = `${line} ${decodeWords(line)}`;
  const addresses = new Set(all.split(/[\s"(),:;<>[\]\\]+/).filter((word) => /[^@]@|@[^@]/.test(word))
    .map((word) => word.replace(/^'(.*)'$/, "$1").replace(/[A-Z]+/g, (letters) => letters.toLowerCase())));
  if (addresses.size > 1) return unclear("its From line holds more than one address, or something that looks like one");
  if (/[\x80-\uffff]/.test([...addresses].join())) return unclear("the address in its From line has letters outside ASCII, which not every program reads the same way");
  const fields = FIELDS.exec(text)![0].length;
  if (fields < start.index) return unclear("a line before its From line is no proper header field, and some programs end the header there", lineAt(text, fields).line);
  // Some programs stop reading at a NUL, and some IMAP servers hand out \x80 in its place.
  const [, named, alone] = /[^\t -~\x81-\uffff]/.test(all) ? [] : FROM_LINE.exec(line) ?? [];
  const address = named ?? alone;
  return address === undefined ? unclear("not every program reads its From line the same way") : { address };
}

/** The line that begins here, with those that continue it: in the letters it was written in, and its size in bytes. */
function lineAt(header: string, start: number): { line: string; size: number } {
  const lines = /^[^\n]*(?:\n[ \t][^\n]*)*/.exec(header.slice(start))![0];
  const bytes = Buffer.from(lines.replace(/\n/g, ""), "latin1");
  return { line: bytes.toString(isUtf8(bytes) ? "utf8" : "latin1"), size: lines.length };
}

/** A line with its encoded words (RFC 2047) as letters. */
function decodeWords(line: string): string {
  return line.replace(/\?=[ \t]+=\?/g, "?==?").replace(/=\?([^?*]*)[^?]*\?([bq])\?([^]*?)\?=/gi, (_word, charset: string, kind: string, letters: string) => {
    const bytes = /b/i.test(kind) ? Buffer.from(letters, "base64")
      : Buffer.from(letters.replace(/_/g, " ").replace(/=([\da-f]{2})/gi, (_code, hex: string) => String.fromCharCode(parseInt(hex, 16))), "latin1");
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // Letters that cannot be read here may spell an address for another program.
      return "\0";
    }
  });
}
