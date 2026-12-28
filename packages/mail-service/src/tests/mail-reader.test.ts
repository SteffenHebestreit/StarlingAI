import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { takeApart } from "../mail-reader.js";

/**
 * Anybody can send a mail that the parser does not survive. Opened by the agent, it stopped or ended the service, and
 * with it the mail, the calendar and the contacts of every account.
 */

const state = vi.hoisted(() => ({ source: "" }));
vi.mock("../imap-client.js", () => ({
  MailAccountClient: class {
    async readMessage(mailbox: string, uid: number) {
      return { accountId: "work", mailbox, uid, source: Buffer.from(state.source) };
    }
  },
}));
/** The processes the mails were read in, with what each was started with. */
const readers = vi.hoisted(() => [] as Array<{ process: ChildProcess; args: string[]; env: unknown }>);
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (command: string, args: string[], options: { env?: unknown }) => {
      const process = real.spawn(command, args, options as object);
      readers.push({ process, args, env: options.env });
      return process;
    },
  };
});
const { createApp } = await import("../app.js");

const mail = (headers: string[], body = "Hello"): string => ["From: Anna <anna@example.com>", "To: me@example.com", ...headers, "", body, ""].join("\r\n");
/** The parser refuses a mail of so many parts, where nobody catches it. */
const BREAKS = mail(["Content-Type: multipart/mixed; boundary=b"], `${"--b\r\n\r\n".repeat(2_000)}--b--`);
/** It never comes back from this one. */
const NEVER_ENDS = mail(["Content-Type: multipart/mixed; boundary=b"], "--b\r\nContent-Type: message/rfc822\r\nContent-Disposition: inline\r\n\r\n--b--");

const account = { id: "work", address: "me@example.com", imap: { host: "h", port: 993, secure: true, user: "u", pass: "p" }, smtp: { host: "h", port: 465, secure: true, user: "u", pass: "p" } };
const store = { getCategory: async () => null, createDraft: async (draft: object) => ({ id: "d1", ...draft }) };
const post = (path: string, body: object) => createApp({ accounts: [account], store: store as never }).request(path, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accountId: "work", ...body }),
});

const running = (): number => readers.filter(({ process }) => process.exitCode === null && process.signalCode === null).length;

describe("a mail the parser breaks down at", () => {
  it.each([
    ["is opened", "/api/messages/read", {}],
    ["has a file fetched from it", "/api/messages/attachment", { index: 1 }],
    ["is answered", "/api/drafts", { to: ["anna@example.com"], subject: "Re", textBody: "Hi", replyTo: { accountId: "work", mailbox: "INBOX", uid: 7 } }],
  ])("is named as one that cannot be read when it %s, and the service goes on", async (_when, path, more) => {
    state.source = BREAKS;
    const response = await post(path, { mailbox: "INBOX", uid: 7, ...more });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: expect.stringMatching(/^Message INBOX#7 of work cannot be read: its reader ended with code \d+\. .*Do not try it again/) });

    state.source = mail(["Subject: Lunch"]);
    const next = await post("/api/messages/read", { mailbox: "INBOX", uid: 8 });
    expect(await next.json()).toMatchObject({ subject: "Lunch", from: '"Anna" <anna@example.com>', textBody: expect.stringContaining("Hello") });
  });
});

describe("a mail the parser never comes back from", () => {
  it("is given up after a while, and others are read meanwhile", async () => {
    const stuck = takeApart(Buffer.from(NEVER_ENDS), undefined, 3_000);
    const refusal = expect(stuck).rejects.toThrow("reading it was not over after 3 s");
    const began = performance.now();
    await expect(takeApart(Buffer.from(mail(["Subject: Lunch"])))).resolves.toMatchObject({ subject: "Lunch" });
    expect(performance.now() - began).toBeLessThan(2_900);
    await refusal;
    // Its process is ended, not left at it: only the one that waits for the next mail is there.
    await vi.waitFor(() => expect(running()).toBeLessThanOrEqual(1));
  });

  it("takes no more than four processes, however many there are of it", async () => {
    const stuck = Promise.allSettled(Array.from({ length: 6 }, () => takeApart(Buffer.from(NEVER_ENDS), undefined, 1_500)));
    await new Promise((later) => setTimeout(later, 1_000));
    expect(running()).toBeLessThanOrEqual(4);
    await stuck;
    await expect(takeApart(Buffer.from(mail(["Subject: Lunch"])))).resolves.toMatchObject({ subject: "Lunch" });
  });
});

describe("the process a mail is read in", () => {
  it("reads one mail after the other, knows no password and has a limit for its memory", async () => {
    // Ends the one that waits from before.
    await takeApart(Buffer.from(BREAKS)).catch(() => undefined);
    const before = readers.length;
    for (let i = 0; i < 3; i += 1) await takeApart(Buffer.from(mail([`Subject: ${i}`])));
    expect(readers).toHaveLength(before + 1);
    expect(readers.at(-1)!.env).toEqual({});
    expect(readers.at(-1)!.args).toContain("--max-old-space-size=512");
  });

  it("does not keep the service running that is to stop", async () => {
    await takeApart(Buffer.from(mail(["Subject: Lunch"])));
    // What keeps the process alive; what has been told not to is not in it.
    expect(process.getActiveResourcesInfo()).not.toContain("ProcessWrap");
  });
});

describe("mails that arrive together", () => {
  it("are all read, each with its own content", async () => {
    const subjects = Array.from({ length: 9 }, (_, i) => `Number ${i}`);
    // One in the middle that breaks its reader takes no other along.
    const reading = [...subjects.map((subject) => takeApart(Buffer.from(mail([`Subject: ${subject}`])))), takeApart(Buffer.from(BREAKS))];
    const read = await Promise.allSettled(reading);
    expect(read.map((one) => (one.status === "fulfilled" ? one.value.subject : one.status))).toEqual([...subjects, "rejected"]);
  });
});
