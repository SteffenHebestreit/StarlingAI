import { HTTPException } from "hono/http-exception";
import { takeApart, type AttachedFile, type TakenApart } from "./mail-reader.js";
import type { ParsedAttachment, ParsedMailMessage } from "./types.js";

export interface RawMailMessage {
  accountId: string;
  mailbox: string;
  uid: number;
  envelope?: {
    subject?: string | null;
    date?: Date | null;
    messageId?: string | null;
    from?: Array<{ name?: string | null; address?: string | null }>;
    to?: Array<{ name?: string | null; address?: string | null }>;
  };
  source: Buffer;
}

function formatAddressList(addresses?: Array<{ name?: string | null; address?: string | null }>): string {
  return (addresses ?? [])
    .map((address) => `${address.name ?? ""} <${address.address ?? ""}>`.trim())
    .filter((value) => value !== "<>")
    .join(", ");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/** The mail as its reader takes it apart (mail-reader.ts); an error that says which one it is when that fails. */
async function read({ source, mailbox, uid, accountId }: RawMailMessage, wanted?: number): Promise<TakenApart> {
  try {
    return await takeApart(source, wanted);
  } catch (err) {
    throw new HTTPException(422, {
      message: `Message ${mailbox}#${uid} of ${accountId} cannot be read: ${err instanceof Error ? err.message : String(err)}. A mail can be made in such a way, by mistake or on purpose. Do not try it again; the other messages can be read.`,
      cause: err,
    });
  }
}

export class EmailParser {
  static async parse(rawMessage: RawMailMessage): Promise<ParsedMailMessage> {
    const parsed = await read(rawMessage);
    const from = parsed.from || formatAddressList(rawMessage.envelope?.from) || "Unknown";
    const to = parsed.to || formatAddressList(rawMessage.envelope?.to) || "Unknown";
    const cc = parsed.cc || "";
    const subject = parsed.subject || rawMessage.envelope?.subject || "(No Subject)";
    const date = parsed.date !== undefined ? new Date(parsed.date) : rawMessage.envelope?.date || new Date();
    let html = parsed.html ?? "";
    const textBody = parsed.text ?? "";
    if (!html && textBody) {
      html = `<pre style="white-space: pre-wrap; word-wrap: break-word; font-family: inherit;">${escapeHtml(textBody)}</pre>`;
    }

    return {
      accountId: rawMessage.accountId,
      mailbox: rawMessage.mailbox,
      uid: rawMessage.uid,
      messageId: parsed.messageId || rawMessage.envelope?.messageId || "",
      // simpleParser already produces these; they were being dropped when the return
      // object was assembled. Without them the reply graph is unreachable, and the
      // only substitute — grouping by subject prefix — is a per-language heuristic
      // ("Re:" vs "AW:") that shatters threads in exactly the corpora that need them.
      inReplyTo: parsed.inReplyTo || "",
      references: parsed.references,
      from,
      to,
      cc,
      subject,
      date: date instanceof Date ? date.toISOString() : String(date),
      html,
      textBody,
      attachments: parsed.attachments.map(describeAttachment),
    };
  }

  /**
   * One attachment with its bytes, by the 1-based index `parse` lists it under. Both parse the
   * same source with the same parser, so the numbering a reader was shown is the numbering
   * this resolves. `found` is null when the message has no attachment at that position; `count`
   * says how many it has.
   */
  static async attachment(rawMessage: RawMailMessage, index: number): Promise<{ count: number; found: { attachment: ParsedAttachment; content: Buffer } | null }> {
    const { attachments, content } = await read(rawMessage, index);
    const match = attachments[index - 1];
    if (!match || !content) return { count: attachments.length, found: null };
    return { count: attachments.length, found: { attachment: { ...describeAttachment(match, index - 1), size: content.length }, content } };
  }
}

function describeAttachment(attachment: AttachedFile, position: number): ParsedAttachment {
  return {
    index: position + 1,
    filename: attachment.filename || `attachment_${position + 1}`,
    contentType: attachment.contentType || "application/octet-stream",
    size: attachment.size,
    embedded: attachment.related,
  };
}