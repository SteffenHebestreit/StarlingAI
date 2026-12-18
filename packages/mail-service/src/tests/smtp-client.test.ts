import { describe, expect, it, vi } from "vitest";

const sendMail = vi.hoisted(() => vi.fn());
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail }) } }));

import { mailOptionsFor, sendDraft } from "../smtp-client.js";
import type { DraftRecord, MailAccountConfig } from "../types.js";

const account = {
  id: "work",
  address: "einkauf@moosgrund.example",
  imap: { host: "imap.example.test", port: 993, secure: true, user: "u", pass: "p" },
  smtp: { host: "smtp.example.test", port: 465, secure: true, user: "u", pass: "p" },
} as MailAccountConfig;

const draft: DraftRecord = {
  id: "d1", accountId: "work", to: ["mira@example.test"], cc: [], bcc: [],
  subject: "AW: Liefervereinbarung", textBody: "Anbei die unterschriebene Fassung.",
  status: "draft", createdAt: "2026-12-18T10:00:00.000Z", updatedAt: "2026-12-18T10:00:00.000Z",
};

describe("the mail a draft is sent as", () => {
  it("carries the draft's files as their bytes", () => {
    const content = Buffer.from("%PDF-1.7 signed");
    const options = mailOptionsFor(account, { ...draft, attachments: [{ filename: "vereinbarung.pdf", contentType: "application/pdf", size: content.length, contentBase64: content.toString("base64") }] });
    expect(options.attachments).toEqual([{ filename: "vereinbarung.pdf", contentType: "application/pdf", content }]);
  });

  it("answers the message by its Message-ID, and a new mail names none", () => {
    const reply = mailOptionsFor(account, {
      ...draft,
      replyTo: { accountId: "work", mailbox: "INBOX", uid: 2210 },
      inReplyTo: "<offer-2@kraeuterkontor.example>",
      references: ["<offer-1@kraeuterkontor.example>", "<offer-2@kraeuterkontor.example>"],
    });
    expect(reply).toMatchObject({ inReplyTo: "<offer-2@kraeuterkontor.example>", references: ["<offer-1@kraeuterkontor.example>", "<offer-2@kraeuterkontor.example>"] });
    // A reply named only by mailbox and uid has no Message-ID to point at: no made-up one is sent.
    const unresolved = mailOptionsFor(account, { ...draft, replyTo: { accountId: "work", mailbox: "INBOX", uid: 2210 } });
    expect(unresolved).not.toHaveProperty("inReplyTo");
    expect(mailOptionsFor(account, draft)).not.toHaveProperty("inReplyTo");
  });

  it("refuses to send a file whose content is gone instead of sending the mail without it", () => {
    expect(() => mailOptionsFor(account, { ...draft, attachments: [{ filename: "a.pdf", contentType: "application/pdf", size: 3 }] })).toThrow(/a\.pdf/);
  });
});

describe("sending a draft", () => {
  it("gives back the message it sent as the sender's copy, the Bcc line kept only there", async () => {
    sendMail.mockReset().mockResolvedValue({});
    const content = Buffer.from("%PDF-1.7 signed");
    const { copy } = await sendDraft(account, {
      ...draft, bcc: ["archiv@moosgrund.example"],
      attachments: [{ filename: "vereinbarung.pdf", contentType: "application/pdf", size: content.length, contentBase64: content.toString("base64") }],
    });
    expect(sendMail).toHaveBeenCalledTimes(1);
    const { envelope, raw } = sendMail.mock.calls[0]![0] as { envelope: { from: string; to: string[] }; raw: Buffer };
    // Every recipient is on the envelope; the bytes the recipients get name no Bcc.
    expect(envelope).toEqual({ from: "einkauf@moosgrund.example", to: ["mira@example.test", "archiv@moosgrund.example"] });
    const sent = raw.toString("utf8");
    const filed = copy.toString("utf8");
    expect(sent).not.toMatch(/^Bcc:/im);
    expect(filed).toMatch(/^Bcc: archiv@moosgrund\.example/im);
    // The same mail: one Message-ID, one date, the same file.
    const header = (text: string, name: string) => new RegExp(`^${name}: (.+)$`, "im").exec(text)?.[1];
    expect(header(filed, "Message-ID")).toBe(header(sent, "Message-ID"));
    expect(header(filed, "Message-ID")).toBeTruthy();
    expect(header(filed, "Date")).toBe(header(sent, "Date"));
    expect(filed).toContain("vereinbarung.pdf");
    expect(filed).toContain(content.toString("base64"));
  });
});
