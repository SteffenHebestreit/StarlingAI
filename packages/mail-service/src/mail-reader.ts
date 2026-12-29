/**
 * Takes a mail apart, in a process of its own.
 *
 * Anybody can send a mail, and the parser is not made for one that is meant to do harm. Some mails of a few
 * hundred bytes it never comes back from, at some it throws where nobody can catch it, and for some it takes
 * minutes, or all the memory there is. In the service's own process one such mail, once somebody opened it, held up
 * or ended the mail of every account. (The gateway's email channel reads its mails the same way: channels/mail-reader.ts
 * in packages/core, which this package does not share code with.)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";

/** What the parser makes of a mail, as far as the service hands it on. */
export interface TakenApart {
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  /** In milliseconds since 1970. */
  date?: number;
  html?: string;
  text?: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  attachments: AttachedFile[];
  /** The bytes of the attachment that was asked for; undefined when there is none at that position. */
  content?: Buffer;
}

export interface AttachedFile {
  filename?: string;
  contentType?: string;
  size: number;
  /** Part of a multipart/related body: shown inside the HTML (a signature logo), not sent alongside it. */
  related: boolean;
}

/** An ordinary mail takes a few milliseconds, one of many megabytes a second or two. Whoever asks waits 20 seconds. */
const READING_MS = 10_000;
/** Mails read at the same time, each in a process of about 60 MB. */
const MOST_AT_ONCE = 4;
/** How long the process waits for the next mail. Starting one takes a fifth of a second. */
const KEPT_MS = 60_000;

/** What the process does: it gets the source of a mail, and the position of an attachment if its bytes are wanted. */
const READER = `
const { simpleParser } = require(process.argv[1]);
process.on("message", async ({ source, wanted }) => {
  const mail = await simpleParser(source);
  const text = (value) => (typeof value === "string" && value ? value : undefined);
  const files = mail.attachments || [];
  const date = mail.date instanceof Date ? mail.date.getTime() : NaN;
  process.send({
    from: text((mail.from || {}).text), to: text((mail.to || {}).text), cc: text((mail.cc || {}).text),
    subject: text(mail.subject), date: Number.isNaN(date) ? undefined : date,
    // For an attachment only its bytes are wanted, and the pictures of a mail can be written into its HTML.
    html: wanted ? undefined : text(mail.html), text: wanted ? undefined : text(mail.text),
    messageId: text(mail.messageId), inReplyTo: text(mail.inReplyTo),
    references: Array.isArray(mail.references) ? mail.references : String(mail.references || "").split(/\\s+/).filter(Boolean),
    attachments: files.map((file) => ({
      filename: text(file.filename), contentType: text(file.contentType), size: file.size || 0, related: file.related === true,
    })),
    content: wanted && files[wanted - 1] ? files[wanted - 1].content || Buffer.alloc(0) : undefined,
  });
});`;

const library = createRequire(import.meta.url).resolve("mailparser");
let atWork = 0;
const waiting: Array<() => void> = [];
/** One that has done its work and waits for the next mail. */
let idle: { reader: ChildProcess; until: NodeJS.Timeout } | undefined;

/** Rejects for a mail that cannot be read. `wanted` is the 1-based position of the attachment whose bytes are asked for. */
export async function takeApart(source: Buffer, wanted?: number, readingMs = READING_MS): Promise<TakenApart> {
  if (atWork >= MOST_AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  else atWork += 1;
  const reader = takeIdle() ?? startReader();
  try {
    const answer = once(reader, "message", { signal: AbortSignal.timeout(readingMs) });
    // Heard below as well: not a second time as one that nobody handles, should the sending itself throw.
    answer.catch(() => undefined);
    reader.send({ source, wanted });
    const [mail] = await answer as [TakenApart];
    keep(reader);
    return mail;
  } catch (err) {
    // It is gone, or still busy with a mail it will not finish. The next mail gets a new one.
    reader.kill("SIGKILL");
    throw err instanceof Error && err.name === "AbortError" ? new Error(`reading it was not over after ${readingMs / 1_000} s`) : err;
  } finally {
    const next = waiting.shift();
    if (next) next();
    else atWork -= 1;
  }
}

function takeIdle(): ChildProcess | undefined {
  const reader = idle?.reader;
  clearTimeout(idle?.until);
  idle = undefined;
  return reader?.connected ? reader : undefined;
}

function keep(reader: ChildProcess): void {
  if (idle) {
    reader.kill();
    return;
  }
  idle = { reader, until: setTimeout(() => takeIdle()?.kill(), KEPT_MS).unref() };
}

function startReader(): ChildProcess {
  // It reads what strangers write, so it gets none of the service's variables, which can hold passwords.
  const reader = spawn(process.execPath, ["--max-old-space-size=512", "-e", READER, library], {
    stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced", env: {}, windowsHide: true,
  });
  // takeApart() hears it while it waits. An error that nobody hears would end the service after all.
  reader.on("error", () => undefined);
  reader.once("exit", (code, signal) => {
    if (idle?.reader === reader) takeIdle();
    reader.emit("error", new Error(`its reader ended with ${signal ?? `code ${code}`}`));
  });
  // The service does not go on running for it.
  reader.unref();
  reader.channel?.unref();
  return reader;
}
