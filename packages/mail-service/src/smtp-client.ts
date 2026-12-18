import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import type { DraftRecord, MailAccountConfig } from "./types.js";

/** A mail that went out: the message as the account's own copy of it, Bcc line kept. */
export interface SentMail {
  copy: Buffer;
}

/**
 * Sends a draft and gives back the account's copy of what was sent. SMTP only delivers: a copy in
 * the Sent folder is the sender's to file, and without one the person found no trace of a mail the
 * service had sent (session 2e243cb6). The message is built once, so the copy carries the same
 * Message-ID, date and files as the mail the recipients got.
 */
export async function sendDraft(account: MailAccountConfig, draft: DraftRecord): Promise<SentMail> {
  const transporter = nodemailer.createTransport({
    host: account.smtp.host,
    port: account.smtp.port,
    secure: account.smtp.secure,
    auth: {
      user: account.smtp.user,
      pass: account.smtp.pass,
    },
  });

  const message = new MailComposer(mailOptionsFor(account, draft)).compile();
  // The envelope names every recipient, Bcc too; the sent bytes carry no Bcc line.
  await transporter.sendMail({ envelope: message.getEnvelope(), raw: await message.build() });
  // The sender's own copy keeps the Bcc line, as a mail client's Sent folder does.
  message.keepBcc = true;
  return { copy: await message.build() };
}

/**
 * What nodemailer is handed for a draft. A reply names the message it answers by that message's
 * own Message-ID (read when the draft was made): "account:mailbox:uid", sent before, is no
 * Message-ID, and the recipient's client could not thread the reply under anything.
 */
export function mailOptionsFor(account: MailAccountConfig, draft: DraftRecord) {
  return {
    from: account.smtp.from ?? account.address,
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
    text: draft.textBody,
    html: draft.htmlBody,
    ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo, references: draft.references?.length ? draft.references : [draft.inReplyTo] } : {}),
    attachments: (draft.attachments ?? []).map((attachment) => {
      if (!attachment.contentBase64) throw new Error(`The draft's attachment ${attachment.filename} has no content left to send.`);
      return { filename: attachment.filename, contentType: attachment.contentType, content: Buffer.from(attachment.contentBase64, "base64") };
    }),
  };
}