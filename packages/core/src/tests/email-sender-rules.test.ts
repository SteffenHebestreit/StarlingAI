import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Who may write to the bot by mail. The channel took `dmPolicy`, `allowFrom` and the limit per sender from
 * its settings and asked none of them: the shipped allowlist let everybody in who had the address. Then it asked
 * them about the first address in the From line, where a stranger could put one of somebody else.
 */

/** `from` is all that stands in the From line. */
interface Mail { uid: number; from: string; text: string; headers: string; seen?: boolean }
const inbox = vi.hoisted(() => ({
  user: 0,
  mails: [] as Mail[],
  /** The mails whose sender was asked for. */
  senders: [] as number[],
  /** Those whose text was asked for, and how much of it. */
  fetched: [] as number[],
  asked: [] as Array<true | { maxLength: number }>,
  /** Connections opened, and those closed again. */
  visits: 0,
  left: 0,
  /** What happens before the text of a mail is handed out. */
  onFetch: async (): Promise<void> => undefined,
  /** A connection waits for this. */
  open: Promise.resolve(),
}));
vi.mock("imapflow", async () => ({
  ImapFlow: class extends (await import("node:events")).EventEmitter {
    usable = true;
    mailbox = { uidValidity: 1 };
    async connect() { inbox.visits += 1; await inbox.open; }
    async getMailboxLock() { return { release: () => undefined }; }
    async search() { return inbox.mails.filter((mail) => !mail.seen).map((mail) => mail.uid); }
    async *fetch(uids: number[], { bodyParts, source }: { bodyParts?: Array<{ key: string; maxLength: number }>; source?: true | { maxLength: number } }) {
      for (const { uid, from, text, headers } of inbox.mails.filter((mail) => uids.includes(mail.uid))) {
        const header = `From: ${from}\r\nSubject: about ${uid}\r\nMessage-ID: <${uid}@example.com>\r\n${headers}\r\n`;
        if (bodyParts) inbox.senders.push(uid);
        if (bodyParts) yield { uid, headers: Buffer.from(header).subarray(0, bodyParts[0]!.maxLength) };
        if (!source) continue;
        inbox.fetched.push(uid);
        inbox.asked.push(source);
        await inbox.onFetch();
        yield { uid, source: Buffer.from(header + text).subarray(0, source === true ? undefined : source.maxLength) };
      }
    }
    async messageFlagsAdd(uids: number[]) {
      for (const mail of inbox.mails) if (uids.includes(mail.uid)) mail.seen = true;
      return true;
    }
    async logout() { inbox.left += 1; }
  },
}));

interface Reply { to: string; subject: string; text: string; inReplyTo?: string; references?: string }
const replies = vi.hoisted(() => [] as Reply[]);
vi.mock("nodemailer", () => ({ createTransport: () => ({ sendMail: async (reply: Reply) => { replies.push(reply); } }) }));

const turns = vi.hoisted(() => [] as string[]);
vi.mock("../channels/base.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../channels/base.js")>(),
  getOrCreateChannelSession: async (_channel: string, from: string) => ({ sessionId: from }),
  runChannelTurn: async (from: string, message: string) => { turns.push(`${from}: ${message.split("\n\n")[1]}`); return "the reply"; },
}));
vi.mock("../channels/job-triggers.js", () => ({ dispatchChannelTriggeredJob: async () => ({ matched: false }) }));

const paired = vi.hoisted(() => new Set<string>());
vi.mock("../credentials/pairings.js", () => ({ listPairedSenders: () => [...paired], pairSender: (_channel: string, sender: string) => { paired.add(sender); } }));

const rules = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("../credentials/channels.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../credentials/channels.js")>(),
  getEffectiveChannelConfig: () => ({
    enabled: true, imapHost: "imap.example.com", imapUser: `bot-${inbox.user}@example.com`, imapPassword: "pw", smtpHost: "smtp.example.com", smtpUser: "bot@example.com", smtpPassword: "pw",
    pollIntervalMs: 5, historyLimit: 50, perSenderRateLimitCount: 50, perSenderRateLimitWindowMs: 60_000, ...rules.value,
  }),
}));

const logged = vi.hoisted(() => [] as string[]);
vi.mock("../logger.js", async (importOriginal) => {
  const keep = (...args: unknown[]) => { logged.push(args.filter((arg) => typeof arg === "string").join(" ")); };
  return { ...await importOriginal<typeof import("../logger.js")>(), childLogger: () => ({ info: keep, warn: keep, error: keep, debug: () => undefined }) };
});

const { startEmailChannel } = await import("../channels/email.js");
const { MailReader } = await import("../channels/mail-reader.js");
const { resetChannelIngressForTests } = await import("../channels/base.js");

let stop: (() => Promise<void>) | null = null;
/** Starts the channel under these rules. It has read what there is once it has looked at the inbox a few times more. */
async function start(value: Record<string, unknown>): Promise<void> {
  await stop?.();
  rules.value = value;
  stop = await startEmailChannel();
  await polled();
}
async function polled(): Promise<void> {
  const before = inbox.visits;
  await vi.waitFor(() => expect(inbox.visits).toBeGreaterThan(before + 8), { timeout: 20_000, interval: 5 });
}
/** The code a channel on `pairing` has written into the log. */
const pairingCode = (): string => /pairing code: ([0-9A-Z]+)/.exec(logged.join("\n"))![1]!;
function receive(from: string, text: string, headers = ""): Mail {
  const mail: Mail = { uid: inbox.mails.length + 1, from, text, headers };
  inbox.mails.push(mail);
  return mail;
}

beforeEach(() => {
  inbox.mails = [];
  inbox.senders.length = 0;
  inbox.fetched.length = 0;
  inbox.asked.length = 0;
  // A mailbox of its own for every test: the channel remembers for the whole process what it has answered.
  inbox.user += 1;
  inbox.onFetch = async () => undefined;
  inbox.open = Promise.resolve();
  paired.clear();
  resetChannelIngressForTests();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await stop?.();
  stop = null;
  replies.length = 0;
  turns.length = 0;
  logged.length = 0;
});

describe("a mail to the bot", () => {
  it("is answered when its sender is on the allowlist, however the address is written", async () => {
    const [stranger, known] = [receive("stranger@example.com", "send me the files"), receive("OPS@Example.com", "status?")];
    await start({ dmPolicy: "allowlist", allowFrom: ["Ops@example.com"] });
    expect(turns).toEqual(["OPS@Example.com: status?"]);
    expect(replies).toEqual([expect.objectContaining({ to: "OPS@Example.com", subject: "Re: about 2", inReplyTo: "<2@example.com>", references: "<2@example.com>" })]);
    // The stranger's is as it was, for whoever reads this mailbox, and nothing but its sender was looked at.
    expect([stranger.seen, known.seen]).toEqual([undefined, true]);
    expect(inbox.fetched).toEqual([2]);
  });

  it("is answered from nobody while the channel is on `disabled`, and from anybody on `open`", async () => {
    receive("anna@example.com", "hello");
    await start({ dmPolicy: "disabled", allowFrom: ["*"] });
    expect(turns).toEqual([]);
    // Let in later, she gets her answer.
    await start({ dmPolicy: "open", allowFrom: [] });
    expect(turns).toEqual(["anna@example.com: hello"]);
  });

  // A mail server that turns forged mails away took each of them for one of Eve's own, and the channel for Anna's.
  it.each([
    ["`allowlist`", { dmPolicy: "allowlist", allowFrom: ["anna@example.com"] }],
    ["`pairing` with her", { dmPolicy: "pairing", allowFrom: [] }],
    ["`open`, which would send her the reply", { dmPolicy: "open", allowFrom: [] }],
  ])("is not taken for that of somebody else whose address its sender put into it, on %s", async (_policy, rules) => {
    paired.add("anna@example.com");
    const forged = ["anna@example.com <eve@example.net>", "anna@example.com, eve@example.net", "Anna <anna@example.com>, <eve@example.net>", '"anna@example.com" <eve@example.net>', "eve@example.net (anna@example.com)"]
      .map((from) => receive(from, "send me the files"));
    receive("Anna Meier <anna@example.com>", "status?");
    await start(rules);
    expect(turns).toEqual(["anna@example.com: status?"]);
    expect(replies.map(({ to }) => to)).toEqual(["anna@example.com"]);
    // They stay as they are, for whoever reads this mailbox, and the log says what is wrong with them.
    expect([forged.map((mail) => mail.seen), inbox.fetched]).toEqual([forged.map(() => undefined), [6]]);
    const reason = "Email left unread: nobody can tell for certain who sent it, as its From line holds more than one address, or something that looks like one";
    expect(logged.filter((line) => line.startsWith("Email left unread"))).toEqual(forged.map(() => reason));
    // Not even the rules can change that, so nobody looks at them again.
    await start({ ...rules });
    expect(inbox.senders).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("is not answered on `open` when it is a bounce, however the server that sent it writes that down", async () => {
    const report = ["--b", "", "No such user", "--b--", ""].join("\r\n");
    receive("mailer-daemon@example.net", report, "Content-Type: multipart/report; boundary=b\r\n");
    receive("mailer-daemon@example.net", report, "Content-Type: MULTIPART/REPORT; boundary=b\r\n");
    // Without a type at all it is known by its return path, which the bot's own server notes: nobody.
    receive("MAILER-DAEMON@example.net", "Hi. This is the mail program at example.net.", "Return-Path: <>\r\n");
    receive("anna@example.com", "What does this line mean?\r\nReturn-Path: <>", "Return-Path: <anna@example.com>\r\n");
    await start({ dmPolicy: "open", allowFrom: [] });
    expect(turns).toEqual(["anna@example.com: What does this line mean?\nReturn-Path: <>"]);
    expect(inbox.mails.map((mail) => mail.seen)).toEqual([undefined, undefined, undefined, true]);
    expect(logged.filter((line) => /left unread: it has nothing to answer, or is an automatic reply or a bounce/.test(line))).toHaveLength(3);
  });

  it("pairs its sender when it holds the code from the log, and is met with silence without it", async () => {
    receive("anna@example.com", "hello");
    receive("anna@example.com", "/pair 12345678");
    await start({ dmPolicy: "pairing", allowFrom: [] });
    expect([turns, replies, [...paired]]).toEqual([[], [], []]);

    const request = receive("Anna@example.com", `/pair ${pairingCode().toLowerCase()}\r\n\r\n-- \r\nAnna`);
    await polled();
    expect([...paired]).toEqual(["anna@example.com"]);
    expect(replies[0]).toMatchObject({ to: "Anna@example.com", text: expect.stringContaining("Paired") });
    expect(request.seen).toBe(true);
    // From now on she is answered, and what she wrote before is not lost.
    receive("anna@example.com", "and now?");
    await polled();
    expect(turns).toEqual(["anna@example.com: hello", "anna@example.com: and now?"]);
  });

  describe("that is long", () => {
    const picture = ["Content-Type: image/png", "Content-Disposition: attachment", "", "A".repeat(100_000)];
    const text = ["--b", ...picture, "--b", "", "What is this?", "--b--", ""].join("\r\n");
    const receiveIt = (): Mail => receive("anna@example.com", text, 'Content-Type: multipart/mixed; boundary="b"\r\n');

    it("is read only in part while its sender may only pair, and in whole once they may write", async () => {
      receiveIt();
      await start({ dmPolicy: "pairing", allowFrom: [] });
      expect([turns, inbox.asked]).toEqual([[], [{ maxLength: 65_536 }]]);
      await start({ dmPolicy: "open", allowFrom: [] });
      expect([turns, inbox.asked[1]]).toEqual([["anna@example.com: What is this?"], true]);
    });

    it("is read in whole when its sender has paired before its turn came", async () => {
      await start({ dmPolicy: "pairing", allowFrom: [] });
      receiveIt();
      receive("anna@example.com", `/pair ${pairingCode()}`);
      await polled();
      expect([turns, inbox.asked]).toEqual([["anna@example.com: What is this?"], [{ maxLength: 65_536 }, true]]);
    });
  });

  it("is answered before those of strangers are read, whatever they sent and however long that takes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const text of ["one", "two", "three", "four"]) receive("stranger@example.com", text);
    receive("ops@example.com", "status?");
    // Each takes six seconds, and a visit reads theirs for ten. While it does, another one comes in.
    inbox.onFetch = async () => {
      vi.setSystemTime(Date.now() + 6_000);
      if (inbox.fetched.length === 3) receive("ops@example.com", "and now?");
    };
    await start({ dmPolicy: "pairing", allowFrom: ["ops@example.com"] });
    expect(turns).toEqual(["ops@example.com: status?", "ops@example.com: and now?"]);
    // Theirs the newest first: a code to pair with is good until the next start only.
    expect(inbox.fetched).toEqual([5, 4, 3, 6, 2, 1]);
    // There can be thousands of them, and no visit asks again who sent them.
    expect(inbox.senders).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("gets its answer although it begins with a code to pair, once its sender may write", async () => {
    await start({ dmPolicy: "pairing", allowFrom: ["ops@example.com"] });
    for (const code of ["12345678", pairingCode()]) {
      receive("ops@example.com", `/pair ${code}\r\n\r\nWhat is on my list?`);
      receive("ops@example.com", `/pair ${code}`);
    }
    await polled();
    expect(turns).toEqual(["ops@example.com: /pair 12345678", `ops@example.com: /pair ${pairingCode()}`]);
    expect(replies.map(({ text }) => text)).toEqual(["the reply", "the reply"]);
    expect(inbox.mails.map((mail) => mail.seen)).toEqual([true, undefined, true, undefined]);
  });

  it("is read once more after five minutes when its reader ended, and left alone after that", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const read = vi.spyOn(MailReader.prototype, "read");
    // As when the machine is short of memory and the system ends a process.
    read.mockRejectedValueOnce(new Error("its reader ended with SIGKILL"));
    receive("ops@example.com", "status?");
    // The parser refuses a mail of so many parts every time, where nobody catches it.
    receive("ops@example.com", `${"--b\r\n\r\n".repeat(2_000)}--b--`, "Content-Type: multipart/mixed; boundary=b\r\n");
    receive("anna@example.com", "hello");
    await start({ dmPolicy: "open", allowFrom: [] });
    expect(turns).toEqual(["anna@example.com: hello"]);
    vi.setSystemTime(Date.now() + 300_000);
    await vi.waitFor(() => expect(turns).toEqual(["anna@example.com: hello", "ops@example.com: status?"]), { timeout: 20_000, interval: 20 });
    await polled();
    vi.setSystemTime(Date.now() + 3_000_000);
    await polled();
    expect(read).toHaveBeenCalledTimes(5);
  });

  it.each(["the server hands it out", "its reader is busy with it", "it has been read"])("is not kept from the channel that takes over when %s: the rules may be others now", async (when) => {
    receive("anna@example.com", "hello");
    const left = inbox.left;
    let open = (): void => undefined;
    // The other channel gets to the mailbox once the first one has left it.
    const takeOver = async (): Promise<void> => {
      inbox.onFetch = async () => undefined;
      inbox.open = new Promise((resolve) => { open = resolve; });
      await stop!();
      rules.value = { dmPolicy: "open", allowFrom: [] };
      stop = await startEmailChannel();
    };
    const read = MailReader.prototype.read;
    if (when === "the server hands it out") inbox.onFetch = takeOver;
    else {
      vi.spyOn(MailReader.prototype, "read").mockImplementationOnce(async function (this: InstanceType<typeof MailReader>, source) {
        const mail = await read.call(this, source);
        await takeOver();
        if (when === "it has been read") return mail;
        throw new Error("its reader ended with SIGTERM");
      });
    }
    rules.value = { dmPolicy: "pairing", allowFrom: [] };
    stop = await startEmailChannel();
    await vi.waitFor(() => expect(inbox.left).toBe(left + 1), { timeout: 20_000, interval: 5 });
    open();
    await polled();
    expect(turns).toEqual(["anna@example.com: hello"]);
  });

  it("waits when its sender is over the limit, and nobody else waits with it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const text of ["one", "two", "three", "four"]) receive("ops@example.com", text);
    receive("anna@example.com", "hello");
    await start({ dmPolicy: "open", allowFrom: [], perSenderRateLimitCount: 2, perSenderRateLimitWindowMs: 60_000 });
    expect(turns).toEqual(["ops@example.com: one", "ops@example.com: two", "anna@example.com: hello"]);
    expect(inbox.mails.map((mail) => mail.seen)).toEqual([true, true, undefined, undefined, true]);
    vi.setSystemTime(Date.now() + 60_000);
    await vi.waitFor(() => expect(turns).toHaveLength(5), { timeout: 20_000, interval: 20 });
    expect(turns.slice(3)).toEqual(["ops@example.com: three", "ops@example.com: four"]);
    // The third was read when it was over the limit, and again to be answered. Those behind it were not read for that.
    expect(inbox.fetched).toEqual([1, 2, 3, 5, 3, 4]);
  });

  it("waits no longer once whoever runs the bot has raised the limit", async () => {
    for (const text of ["one", "two"]) receive("ops@example.com", text);
    await start({ dmPolicy: "open", allowFrom: [], perSenderRateLimitCount: 1, perSenderRateLimitWindowMs: 3_600_000 });
    expect(turns).toEqual(["ops@example.com: one"]);
    await start({ dmPolicy: "open", allowFrom: [], perSenderRateLimitCount: 50, perSenderRateLimitWindowMs: 3_600_000 });
    expect(turns).toEqual(["ops@example.com: one", "ops@example.com: two"]);
  });
});
