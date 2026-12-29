import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MailboxSearchCount } from "../imap-client.js";

/**
 * 2026-10-17: the agent told the user their mailbox was empty. The INBOX held 570 messages; imapflow
 * had switched on IMAP4rev2, which Strato offers, and in that mode Strato answers SEARCH ALL with an
 * empty ESEARCH. Every search found nothing, and nothing said so.
 */

const state = vi.hoisted(() => ({
  options: [] as Array<Record<string, unknown>>,
  searchResult: [] as number[],
  exists: 570,
  mailboxes: [] as Array<{ path: string; name: string; specialUse?: string }>,
  appended: [] as Array<{ path: string; content: Buffer; flags?: string[] }>,
  connectionLost: false,
}));

vi.mock("imapflow", async () => ({
  // An event emitter, as the library's class is: an "error" nobody listens to throws.
  ImapFlow: class extends (await import("node:events")).EventEmitter {
    mailbox = { exists: state.exists };
    usable = true;
    constructor(options: Record<string, unknown>) {
      super();
      state.options.push(options);
    }
    async connect() {}
    async list() { return state.mailboxes.map((mailbox) => ({ pathAsListed: mailbox.path, flags: new Set<string>(), ...mailbox })); }
    async append(path: string, content: Buffer, flags?: string[]) {
      state.appended.push({ path, content, flags });
      return { destination: path, uid: 1 };
    }
    async getMailboxLock() { return { release: () => undefined }; }
    async search() {
      if (!state.connectionLost) return state.searchResult;
      this.usable = false;
      this.emit("error", new Error("read ECONNRESET"));
      return false;
    }
    async *fetch() { /* no messages */ }
    async logout() {}
    close() {}
  },
}));

const { MailAccountClient, assertSearchConsistent } = await import("../imap-client.js");

const account = {
  id: "work",
  address: "me@example.com",
  imap: { host: "imap.example.com", port: 993, secure: true, user: "me", pass: "secret" },
  smtp: { host: "smtp.example.com", port: 465, secure: true, user: "me", pass: "secret" },
} as never;

describe("searching a mailbox", () => {
  beforeEach(() => {
    state.options.length = 0;
    state.searchResult = [];
    state.exists = 570;
  });

  it("connects without switching on the extensions the server offers", async () => {
    await new MailAccountClient(account).searchSummaries("is:unread", ["INBOX"], 5);
    expect(state.options[0]).toMatchObject({ disableAutoEnable: true });
  });

  // The library catches the error itself and answers the search with `false`. That was read as "nothing
  // found", so a connection lost in the search told the user they had no unread mail.
  it("fails when the connection is lost, which the library reports as an event that would end the service unheard", async () => {
    state.connectionLost = true;
    try {
      await expect(new MailAccountClient(account).searchSummaries("is:unread", ["INBOX"], 5)).rejects.toThrow(/connection to the mail server was lost while INBOX of work was being searched/);
    } finally {
      state.connectionLost = false;
    }
  });

  it("fails, rather than answer 'no messages', when a search for everything finds none in a full mailbox", async () => {
    await expect(new MailAccountClient(account).searchSummaries("", ["INBOX"], 2)).rejects.toThrow(/INBOX, which holds 570/);
  });

  it("answers an ordinary empty result for a narrower query, or a mailbox that is empty", async () => {
    await expect(new MailAccountClient(account).searchSummaries("is:unread", ["INBOX"], 5)).resolves.toEqual([]);
    state.exists = 0;
    await expect(new MailAccountClient(account).searchSummaries("", ["INBOX"], 5)).resolves.toEqual([]);
  });

  it("reports how many messages matched and how many the mailbox holds, beyond the ones it lists", async () => {
    state.searchResult = [3, 9, 27];
    const counts: MailboxSearchCount[] = [];
    await new MailAccountClient(account).searchSummaries("is:unread", ["INBOX"], 2, counts);
    expect(counts).toEqual([{ accountId: "work", mailbox: "INBOX", matched: 3, exists: 570 }]);
  });

  it("judges only a search for everything", () => {
    expect(() => assertSearchConsistent("INBOX", { all: true }, 0, 3)).toThrow();
    expect(() => assertSearchConsistent("INBOX", { all: true }, 3, 3)).not.toThrow();
    expect(() => assertSearchConsistent("INBOX", { all: true, seen: false }, 0, 3)).not.toThrow();
    expect(() => assertSearchConsistent("INBOX", { all: true }, 0, undefined)).not.toThrow();
  });
});

describe("filing a sent mail", () => {
  beforeEach(() => {
    state.appended.length = 0;
  });

  it("puts it into the account's Sent folder, marked read", async () => {
    state.mailboxes = [
      { path: "INBOX", name: "INBOX" },
      { path: "Sent Items", name: "Sent Items", specialUse: "\\Sent" },
    ];
    const message = Buffer.from("Message-ID: <sent-1@example.com>\r\n\r\nAnbei.");
    await expect(new MailAccountClient(account).appendToSent(message)).resolves.toEqual({ mailbox: "Sent Items" });
    expect(state.appended).toEqual([{ path: "Sent Items", content: message, flags: ["\\Seen"] }]);
  });

  it("finds a Sent folder by its name when the server marks none", async () => {
    state.mailboxes = [{ path: "INBOX", name: "INBOX" }, { path: "INBOX.Gesendet", name: "Gesendet" }];
    await expect(new MailAccountClient(account).appendToSent(Buffer.from("x"))).resolves.toEqual({ mailbox: "INBOX.Gesendet" });
  });

  it("makes up no folder for an account that has none", async () => {
    state.mailboxes = [{ path: "INBOX", name: "INBOX" }];
    await expect(new MailAccountClient(account).appendToSent(Buffer.from("x"))).resolves.toBeNull();
    expect(state.appended).toEqual([]);
  });
});
