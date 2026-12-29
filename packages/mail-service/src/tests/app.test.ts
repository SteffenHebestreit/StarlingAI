import { beforeEach, describe, expect, it, vi } from "vitest";

const listMailboxesMock = vi.fn();
const createMailboxMock = vi.fn();
const deleteMailboxMock = vi.fn();
const searchMock = vi.fn();
const readMessageMock = vi.fn();
const moveMessageMock = vi.fn();
const deleteMessageMock = vi.fn();
const appendToSentMock = vi.fn();
const sendDraftMock = vi.fn();

vi.mock("../imap-client.js", () => ({
  MailAccountClient: class {
    async onOneConnection<T>(work: () => Promise<T>) { return work(); }
    async listMailboxes() {
      return listMailboxesMock();
    }

    async createMailbox(path: string) {
      return createMailboxMock(path);
    }

    async deleteMailbox(path: string) {
      return deleteMailboxMock(path);
    }

    async search(query: string, mailboxes?: string[], limit?: number) {
      return searchMock(query, mailboxes, limit);
    }

    async readMessage(mailbox: string, uid: number) {
      return readMessageMock(mailbox, uid);
    }

    async moveMessage(mailbox: string, uid: number, destinationMailbox: string) {
      return moveMessageMock(mailbox, uid, destinationMailbox);
    }

    async deleteMessage(mailbox: string, uid: number, permanent?: boolean) {
      return deleteMessageMock(mailbox, uid, permanent);
    }

    async appendToSent(message: Buffer) {
      return appendToSentMock(message);
    }
  },
}));

vi.mock("../smtp-client.js", () => ({
  sendDraft: (...args: unknown[]) => sendDraftMock(...args),
}));

vi.mock("../email-parser.js", () => ({
  EmailParser: {
    parse: vi.fn(async (message: Record<string, unknown>) => ({
      accountId: String(message["accountId"] ?? "work"),
      mailbox: String(message["mailbox"] ?? "INBOX"),
      uid: Number(message["uid"] ?? 1),
      messageId: "msg-1",
      from: "sender@example.com",
      to: "user@example.com",
      cc: "",
      subject: "Subject",
      date: "2026-04-03T00:00:00.000Z",
      html: "",
      textBody: "Body",
      attachments: [],
    })),
  },
}));

import { createApp } from "../app.js";

const accounts = [{
  id: "work",
  address: "user@example.com",
  imap: { host: "imap.example.com", port: 993, secure: true, user: "user", pass: "pass" },
  smtp: { host: "smtp.example.com", port: 465, secure: true, user: "user", pass: "pass" },
}];

const store = {
  getCategory: vi.fn(async () => null),
  categorize: vi.fn(async () => undefined),
  createDraft: vi.fn(),
  getDraft: vi.fn(),
  updateDraft: vi.fn(),
  markDraftSent: vi.fn(),
};

describe("mail service app", () => {
  beforeEach(() => {
    listMailboxesMock.mockReset();
    createMailboxMock.mockReset();
    deleteMailboxMock.mockReset();
    searchMock.mockReset();
    readMessageMock.mockReset();
    moveMessageMock.mockReset();
    deleteMessageMock.mockReset();
    store.getCategory.mockClear();
  });

  it("creates a mailbox for an account", async () => {
    createMailboxMock.mockResolvedValue({
      path: "Projects/Invoices",
      name: "Invoices",
      specialUse: null,
      delimiter: "/",
    });

    const app = createApp({ accounts, store: store as never });
    const response = await app.fetch(new Request("http://mail.local/api/mailboxes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "work", path: "Projects/Invoices" }),
    }));

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ path: "Projects/Invoices" });
    expect(createMailboxMock).toHaveBeenCalledWith("Projects/Invoices");
  });

  it("moves messages and creates the destination mailbox when requested", async () => {
    createMailboxMock.mockResolvedValue({
      path: "Projects/Invoices",
      name: "Invoices",
      specialUse: null,
      delimiter: "/",
    });
    moveMessageMock.mockResolvedValue({ destination: "Projects/Invoices" });

    const app = createApp({ accounts, store: store as never });
    const response = await app.fetch(new Request("http://mail.local/api/messages/move", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [{ accountId: "work", mailbox: "INBOX", uid: 42 }],
        destinationMailbox: "Projects/Invoices",
        createDestination: true,
      }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ count: 1, destinationMailbox: "Projects/Invoices" });
    expect(createMailboxMock).toHaveBeenCalledWith("Projects/Invoices");
    expect(moveMessageMock).toHaveBeenCalledWith("INBOX", 42, "Projects/Invoices");
  });

  it("deletes an empty mailbox for an account", async () => {
    deleteMailboxMock.mockResolvedValue({ deleted: true, path: "Projects/Invoices" });

    const app = createApp({ accounts, store: store as never });
    const response = await app.fetch(new Request("http://mail.local/api/mailboxes", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "work", path: "Projects/Invoices" }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ deleted: true, path: "Projects/Invoices" });
    expect(deleteMailboxMock).toHaveBeenCalledWith("Projects/Invoices");
  });

  it("deletes messages through the delete endpoint", async () => {
    deleteMessageMock.mockResolvedValue({ deleted: true, movedToTrash: true, destination: "Trash" });

    const app = createApp({ accounts, store: store as never });
    const response = await app.fetch(new Request("http://mail.local/api/messages/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [{ accountId: "work", mailbox: "INBOX", uid: 99 }],
        permanent: false,
      }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ count: 1, permanent: false });
    expect(deleteMessageMock).toHaveBeenCalledWith("INBOX", 99, false);
  });
});

describe("a draft PATCH", () => {
  it("that changes the subject leaves cc and bcc as they are", async () => {
    // zod 4 runs a default inside .partial(): cc and bcc came back as [], and draft-store spreads the
    // patch over the stored draft, which emptied both lists.
    store.getDraft.mockResolvedValueOnce({
      id: "d1", accountId: "work", to: ["a@example.com"], cc: ["c@example.com"], bcc: ["b@example.com"],
      subject: "old", textBody: "t", status: "draft",
    });
    store.updateDraft.mockImplementationOnce(async (id: string, patch: Record<string, unknown>) => ({ id, ...patch }));
    const app = createApp({ accounts, store: store as never });
    const response = await app.request("/api/drafts/d1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subject: "new" }),
    });
    expect(response.status).toBe(200);
    expect(store.updateDraft).toHaveBeenLastCalledWith("d1", { subject: "new" });
  });
});

describe("a draft's attachments and the message it answers", () => {
  const pdf = Buffer.from("%PDF-1.7 signed agreement").toString("base64");
  const post = (app: ReturnType<typeof createApp>, body: Record<string, unknown>) => app.request("/api/drafts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId: "work", to: ["mira@example.test"], subject: "AW: Liefervereinbarung", textBody: "Anbei die unterschriebene Fassung.", ...body }),
  });

  beforeEach(() => {
    store.createDraft.mockReset();
    store.createDraft.mockImplementation(async (input: Record<string, unknown>) => ({ id: "d2", status: "draft", ...input }));
    readMessageMock.mockReset();
  });

  it("keeps each file with its decoded size, and answers without the files' content", async () => {
    const app = createApp({ accounts, store: store as never });
    const response = await post(app, { attachments: [{ filename: "vereinbarung_unterschrieben.pdf", contentType: "application/pdf", contentBase64: pdf }] });
    expect(response.status).toBe(201);
    expect(store.createDraft).toHaveBeenCalledWith(expect.objectContaining({
      attachments: [{ filename: "vereinbarung_unterschrieben.pdf", contentType: "application/pdf", contentBase64: pdf, size: 25 }],
    }));
    const answered = await response.json() as { attachments: Array<Record<string, unknown>> };
    expect(answered.attachments).toEqual([{ filename: "vereinbarung_unterschrieben.pdf", contentType: "application/pdf", size: 25 }]);
  });

  it("refuses files that together are more than one mail carries, and a path for a file name", async () => {
    const app = createApp({ accounts, store: store as never });
    const big = Buffer.alloc(8 * 1024 * 1024).toString("base64");
    const tooMuch = await post(app, { attachments: [
      { filename: "a.pdf", contentType: "application/pdf", contentBase64: big },
      { filename: "b.pdf", contentType: "application/pdf", contentBase64: big },
    ] });
    expect(tooMuch.status).toBe(413);
    const aPath = await post(app, { attachments: [{ filename: "../secrets/key.pdf", contentType: "application/pdf", contentBase64: pdf }] });
    expect(aPath.status).toBe(400);
    expect(await aPath.json()).toEqual({ error: "attachments.0.filename: a file name, not a path" });
    const aHeader = await post(app, { attachments: [{ filename: "a.pdf", contentType: "application/pdf\r\nBcc: x@example.test", contentBase64: pdf }] });
    expect(aHeader.status).toBe(400);
    expect(store.createDraft).not.toHaveBeenCalled();
  });

  it("threads a reply under the answered message's own Message-ID and its references", async () => {
    readMessageMock.mockResolvedValueOnce({ accountId: "work", mailbox: "INBOX", uid: 2210 });
    const { EmailParser } = await import("../email-parser.js");
    vi.mocked(EmailParser.parse).mockResolvedValueOnce({
      accountId: "work", mailbox: "INBOX", uid: 2210, messageId: "<offer-2@kraeuterkontor.example>",
      inReplyTo: "<offer-1@kraeuterkontor.example>", references: ["<offer-1@kraeuterkontor.example>"],
      from: "mira@example.test", to: "user@example.com", cc: "", subject: "Liefervereinbarung", date: "2026-12-14T09:00:00.000Z",
      html: "", textBody: "Bitte unterschreiben.", attachments: [],
    });
    const app = createApp({ accounts, store: store as never });
    const response = await post(app, { replyTo: { accountId: "work", mailbox: "INBOX", uid: 2210 } });
    expect(response.status).toBe(201);
    expect(readMessageMock).toHaveBeenCalledWith("INBOX", 2210);
    expect(store.createDraft).toHaveBeenCalledWith(expect.objectContaining({
      inReplyTo: "<offer-2@kraeuterkontor.example>",
      references: ["<offer-1@kraeuterkontor.example>", "<offer-2@kraeuterkontor.example>"],
    }));
  });

  it("makes no draft for a reply to a message that is not there", async () => {
    readMessageMock.mockResolvedValueOnce(null);
    const app = createApp({ accounts, store: store as never });
    const response = await post(app, { replyTo: { accountId: "work", mailbox: "INBOX", uid: 9 } });
    expect(response.status).toBe(404);
    expect(store.createDraft).not.toHaveBeenCalled();
  });

  it("shows a stored draft's files without their content", async () => {
    store.getDraft.mockResolvedValueOnce({
      id: "d3", accountId: "work", to: ["mira@example.test"], cc: [], bcc: [], subject: "s", textBody: "t", status: "draft",
      attachments: [{ filename: "a.pdf", contentType: "application/pdf", size: 25, contentBase64: pdf }],
    });
    const app = createApp({ accounts, store: store as never });
    const text = await (await app.request("/api/drafts/d3")).text();
    expect(JSON.parse(text)).toMatchObject({ attachments: [{ filename: "a.pdf", contentType: "application/pdf", size: 25 }] });
    expect(text).not.toContain(pdf);
  });

  it("replaces a draft's files on a PATCH that lists them", async () => {
    store.getDraft.mockResolvedValueOnce({ id: "d1", accountId: "work", to: ["mira@example.test"], cc: [], bcc: [], subject: "s", textBody: "t", status: "draft" });
    store.updateDraft.mockImplementationOnce(async (id: string, patch: Record<string, unknown>) => ({ id, ...patch }));
    const app = createApp({ accounts, store: store as never });
    const response = await app.request("/api/drafts/d1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attachments: [{ filename: "b.pdf", contentType: "application/pdf", contentBase64: pdf }] }),
    });
    expect(response.status).toBe(200);
    expect(store.updateDraft).toHaveBeenLastCalledWith("d1", { attachments: [{ filename: "b.pdf", contentType: "application/pdf", contentBase64: pdf, size: 25 }] });
    expect(await response.text()).not.toContain(pdf);
  });
});

describe("sending a draft", () => {
  const draft = { id: "d7", accountId: "work", to: ["mira@example.test"], cc: [], bcc: [], subject: "AW: Liefervereinbarung", textBody: "Anbei.", status: "draft" };
  const copy = Buffer.from("Message-ID: <sent-1@example.com>\r\n\r\nAnbei.");
  const send = (app: ReturnType<typeof createApp>) => app.request("/api/drafts/d7/send", { method: "POST" });

  beforeEach(() => {
    appendToSentMock.mockReset();
    sendDraftMock.mockReset().mockResolvedValue({ copy });
    store.getDraft.mockReset().mockResolvedValue(draft);
    store.markDraftSent.mockReset().mockResolvedValue({ ...draft, status: "sent" });
  });

  it("files the mail it sent into the account's Sent folder and says where", async () => {
    // SMTP only delivers: the person found no trace of a sent mail in their Sent folder (2e243cb6).
    appendToSentMock.mockResolvedValueOnce({ mailbox: "Sent Items" });
    const response = await send(createApp({ accounts, store: store as never }));
    expect(response.status).toBe(200);
    expect(appendToSentMock).toHaveBeenCalledWith(copy);
    expect(await response.json()).toMatchObject({ status: "sent", sentCopy: { saved: true, mailbox: "Sent Items" } });
  });

  it("answers a mail that went out as sent when its copy cannot be filed, and says why", async () => {
    appendToSentMock.mockRejectedValueOnce(new Error("APPEND failed: over quota"));
    const response = await send(createApp({ accounts, store: store as never }));
    expect(response.status).toBe(200);
    expect(store.markDraftSent).toHaveBeenCalledWith("d7");
    expect(await response.json()).toMatchObject({ status: "sent", sentCopy: { saved: false, reason: "APPEND failed: over quota" } });
  });

  it("files no copy for an account whose provider files sent mail itself", async () => {
    const own = [{ ...accounts[0]!, smtp: { ...accounts[0]!.smtp, saveToSent: false } }];
    const response = await send(createApp({ accounts: own, store: store as never }));
    expect(appendToSentMock).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ sentCopy: { saved: false, reason: expect.stringMatching(/saveToSent is off/) } });
  });
});
