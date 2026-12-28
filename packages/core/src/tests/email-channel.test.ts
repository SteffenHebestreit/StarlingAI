import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startEmailChannel, type EmailStopFn } from "../channels/email.js";
import { MailReader } from "../channels/mail-reader.js";
import { getChannelStatus, registerChannel, resetChannelRegistryForTests } from "../channels/registry.js";

/**
 * The email channel answers every unread mail of its inbox once, one after the other, and marks it read.
 *
 * It set the read mark while the FETCH that lists the mails was still being read. The library sends no
 * other command during a FETCH: the mark waited until the connection timed out after five minutes, the
 * next poll found the mail unread and answered it again, and no mail behind it was ever reached.
 *
 * A stand-in of the library takes the mark at any time and showed nothing of this. So the library is the
 * real one here, against a small server on loopback; what surrounds the channel is counted.
 */

interface Mail {
  uid: number; from: string; text: string; date?: string; headers?: string; seen?: boolean;
  /** What the server answers with NIL when it is asked for it. */
  nil?: "BODY[HEADER]<0>" | "BODY[]";
}
interface Reply { to: string; headers?: Record<string, string> }

const channel = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  turns: [] as string[],
  /** What the assistant got for each of them. */
  messages: [] as string[],
  replies: [] as Reply[],
  /** What a turn does with the text of a mail; its answer is the reply. */
  turn: (async () => "the reply") as (text: string) => Promise<string>,
  onReply: (() => undefined) as (reply: Reply) => void,
}));

vi.mock("nodemailer", () => ({
  createTransport: () => ({ sendMail: async (reply: Reply) => { channel.replies.push(reply); channel.onReply(reply); } }),
}));
vi.mock("../config/loader.js", () => ({ getConfig: () => ({ channels: { email: {} } }) }));
vi.mock("../credentials/channels.js", () => ({ getEffectiveChannelConfig: () => channel.config }));
vi.mock("../credentials/pairings.js", () => ({ listPairedSenders: () => [], pairSender: () => undefined }));
vi.mock("../channels/job-triggers.js", () => ({ dispatchChannelTriggeredJob: async () => ({ matched: false }) }));
vi.mock("../channels/delivery.js", () => ({
  deliverWithRetry: async (send: () => Promise<void>) => { await send(); return { delivered: true, attempts: 1 }; },
}));
vi.mock("../channels/base.js", () => ({
  resolveToken: (value?: string) => value ?? "",
  logPairingCode: () => undefined,
  checkDmPolicy: () => "allow",
  checkChannelIngress: () => ({ allowed: true }),
  recordChannelSenderRefused: () => undefined,
  getOrCreateChannelSession: async (_channel: string, from: string) => ({ sessionId: from }),
  runChannelTurn: async (_sessionId: string, message: string) => {
    const text = message.slice(message.indexOf("\n\n") + 2);
    channel.messages.push(message);
    channel.turns.push(text);
    return channel.turn(text);
  },
}));

interface ServerOptions {
  /** What the server does at a command in place of its work, if anything. */
  at?: (command: string) => "hangs up" | `NO ${string}` | `OK ${string}` | undefined;
  /** The number it gives its numbering of the mails, asked for at every login. */
  uidValidity?: () => number;
  /** What it offers beside plain IMAP. */
  offers?: string;
  /** How many connections must say LOGOUT before it answers them, all at once. */
  leaveTogether?: number;
  pollIntervalMs?: number;
}

const connections = new Set<net.Socket>();
const servers: net.Server[] = [];
const running: EmailStopFn[] = [];
let mailboxes = 0;

/** Starts the channel on an inbox that holds these mails. Answers what the channel sent to the server. */
async function start(mails: Mail[], { at = () => undefined, uidValidity = () => 1, offers = "", leaveTogether = 1, pollIntervalMs = 10 }: ServerOptions = {}) {
  const commands: string[] = [];
  const leaving: Array<() => void> = [];
  /** The mails a range such as "1", "1:2,4" or "1:*" names. */
  const mailsIn = (args: string): Mail[] => {
    const ranges = args.split(" ")[0]!.split(",").map((range) => range.split(":").map((end) => (end === "*" ? Infinity : Number(end))));
    return mails.filter(({ uid }) => ranges.some(([from = 0, to = from]) => uid >= from && uid <= to));
  };
  const fetched = (args: string) => ({ uid, from, text, date, headers = "", nil }: Mail): string => {
    const subject = `about ${text.split("\r\n", 1)[0]}`;
    const source = `From: ${from}\r\nSubject: ${subject}\r\n${date ? `Date: ${date}\r\n` : ""}${headers}\r\n${text}`;
    const parts = [`UID ${uid}`];
    const add = (name: Mail["nil"], part: string): void => { parts.push(nil === name ? `${name} NIL` : `${name} {${part.length}}\r\n${part}`); };
    const [, most] = /BODY\.PEEK\[HEADER\]<0\.(\d+)>/.exec(args) ?? [];
    if (most) add("BODY[HEADER]<0>", source.slice(0, Math.min(Number(most), source.indexOf("\r\n\r\n") + 4)));
    if (args.includes("BODY.PEEK[]")) add("BODY[]", source);
    return `${uid} FETCH (${parts.join(" ")})`;
  };
  const capabilities = `CAPABILITY IMAP4rev1 UIDPLUS${offers}`;
  const work: Record<string, (args: string) => string[]> = {
    CAPABILITY: () => [capabilities],
    SELECT: () => [`${mails.length} EXISTS`, "FLAGS (\\Seen)", "OK [PERMANENTFLAGS (\\Seen)] kept", `OK [UIDVALIDITY ${uidValidity()}] valid`],
    "UID SEARCH": (args) => [["SEARCH", ...mails.filter((mail) => !(mail.seen && args.includes("UNSEEN"))).map((mail) => mail.uid)].join(" ")],
    "UID FETCH": (args) => mailsIn(args).map(fetched(args)),
    // Counts the mails where the other names them by uid, which is the same here.
    FETCH: (args) => mailsIn(args).map(fetched(args)),
    "UID STORE": (args) => {
      if (args.includes("+FLAGS") && args.includes("\\Seen")) for (const mail of mailsIn(args)) mail.seen = true;
      return [];
    },
  };

  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => undefined);
    socket.write(`* OK [${capabilities}] ready\r\n`);
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
      for (let end = received.indexOf("\r\n"); end >= 0; end = received.indexOf("\r\n")) {
        const [tag, ...words] = received.slice(0, end).split(" ");
        received = received.slice(end + 2);
        const command = words.join(" ");
        commands.push(command);
        if (command === "LOGOUT") {
          leaving.push(() => socket.end(`* BYE bye\r\n${tag} OK bye\r\n`));
          if (leaving.length >= leaveTogether) for (const leave of leaving.splice(0)) leave();
          return;
        }
        const failure = at(command);
        if (failure === "hangs up") { socket.resetAndDestroy(); return; }
        const name = words.splice(0, words[0] === "UID" ? 2 : 1).join(" ");
        const answers = failure ? [] : work[name]?.(words.join(" ")) ?? [];
        socket.write([...answers.map((answer) => `* ${answer}`), `${tag} ${failure ?? "OK done"}`, ""].join("\r\n"));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);

  // A mailbox of its own for every test: the channel remembers for the whole process what it has answered.
  const user = `bot-${++mailboxes}@example.com`;
  channel.config = {
    enabled: true, allowFrom: [],
    imapHost: "127.0.0.1", imapPort: (server.address() as AddressInfo).port, imapUser: user, imapPassword: "pass",
    smtpHost: "127.0.0.1", smtpUser: user, smtpPassword: "pass",
    pollIntervalMs,
  };
  registerChannel("email", true);
  const stop = (await startEmailChannel())!;
  running.push(stop);
  return { commands, stop };
}

const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 20_000, interval: 10 });

/** Waits for polls enough to answer a mail again that is not left alone. */
async function morePolls(commands: string[]): Promise<void> {
  const searches = (): number => commands.filter((command) => command.startsWith("UID SEARCH")).length;
  const before = searches();
  await until(() => expect(searches()).toBeGreaterThan(before + 3));
}

const twoMails = (): Mail[] => [
  { uid: 1, from: "anna@example.com", text: "first" },
  { uid: 2, from: "bert@example.com", text: "second" },
];
const isForText = (command: string): boolean => command.startsWith("UID FETCH") && command.includes("BODY.PEEK[]");
const seen = (mails: Mail[]): boolean[] => mails.map((mail) => mail.seen === true);
/** The parser refuses a mail of so many parts, where nobody catches it. */
const BREAKS = { headers: "Content-Type: multipart/mixed; boundary=b\r\n", text: `${"--b\r\n\r\n".repeat(2_000)}--b--` };

let numbering = 1;
const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
  for (const server of servers.splice(0)) server.close();
  for (const connection of connections) connection.destroy();
  channel.turns.length = 0;
  channel.messages.length = 0;
  channel.replies.length = 0;
  channel.turn = async () => "the reply";
  channel.onReply = () => undefined;
  vi.restoreAllMocks();
  resetChannelRegistryForTests();
});

describe.each([
  ["keeps its numbering", 0],
  // It got the same mail answered at every poll, and the next one was never reached.
  ["numbers them anew at every login", 1],
])("the mails of an inbox whose server %s", (_what, step) => {
  const uidValidity = (): number => (numbering += step);

  it("are answered once each, the oldest first, and marked read", async () => {
    const mails = twoMails();
    const { commands } = await start(mails, { uidValidity });
    await until(() => expect(seen(mails)).toEqual([true, true]));
    await morePolls(commands);
    expect(channel.turns).toEqual(["first", "second"]);
    expect(channel.replies.map((reply) => reply.to)).toEqual(["anna@example.com", "bert@example.com"]);
  });

  it("are taken by one of two channels that fetch them at the same time", async () => {
    const mails = twoMails();
    // A channel takes a mail once it has left the server: both have it by then.
    const { commands } = await start(mails, { uidValidity, leaveTogether: 2 });
    running.push((await startEmailChannel())!);
    await until(() => expect(seen(mails)).toEqual([true, true]));
    await morePolls(commands);
    expect([...channel.turns].sort()).toEqual(["first", "second"]);
  });

  it("are tried again in turn, so that one is reached behind two at which the server always hangs up", async () => {
    let tries = 0;
    const mails: Mail[] = [...twoMails(), { uid: 3, from: "cleo@example.com", text: "third" }];
    await start(mails, {
      uidValidity,
      at: (command) => (/^UID FETCH [12] /.test(command) || (command.startsWith("UID FETCH 3 ") && ++tries === 1) ? "hangs up" : undefined),
    });
    await until(() => expect(seen(mails)).toEqual([false, false, true]));
    expect(channel.turns).toEqual(["third"]);
  });

  // It can take the parser long to break down, and every poll would wait for it.
  it("are not given to the parser again when it broke down at them", async () => {
    const read = vi.spyOn(MailReader.prototype, "read");
    const { commands } = await start([{ uid: 1, from: "anna@example.com", ...BREAKS }], { uidValidity });
    await until(() => expect(read).toHaveBeenCalled());
    await morePolls(commands);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("the mails of the inbox", () => {
  it("are answered once each although they have another number at every login", async () => {
    const mails = twoMails();
    const { commands } = await start(mails, {
      uidValidity: () => {
        for (const mail of mails) mail.uid += 2;
        return ++numbering;
      },
    });
    await until(() => expect(seen(mails)).toEqual([true, true]));
    await morePolls(commands);
    expect(channel.turns).toEqual(["first", "second"]);
  });

  it("are answered under a number that an answered one had before the server numbered them anew", async () => {
    let now = 1;
    const mails: Mail[] = [{ uid: 1, from: "anna@example.com", text: "first" }];
    await start(mails, { uidValidity: () => now });
    await until(() => expect(seen(mails)).toEqual([true]));
    now = 2;
    mails[0] = { uid: 1, from: "bert@example.com", text: "second" };
    await until(() => expect(seen(mails)).toEqual([true]));
    expect(channel.turns).toEqual(["first", "second"]);
  });

  // A mail can take long to read. A restart meanwhile found the answered one unread, and it was answered again.
  it("get their mark before the next one is read", async () => {
    const mails = twoMails();
    const { commands } = await start(mails);
    await until(() => expect(seen(mails)).toEqual([true, true]));
    const inOrder = commands.filter((command) => command.startsWith("UID STORE") || isForText(command)).map((command) => command.split(" ", 3).join(" "));
    expect(inOrder).toEqual(["UID FETCH 1", "UID STORE 1", "UID FETCH 2", "UID STORE 2"]);
  });

  it("are both answered when one repeats the other word for word", async () => {
    const mails: Mail[] = [1, 2].map((uid) => ({ uid, from: "anna@example.com", text: "the same" }));
    await start(mails);
    await until(() => expect(seen(mails)).toEqual([true, true]));
    expect(channel.turns).toEqual(["the same", "the same"]);
  });

  it("are left alone when their owner has read them", async () => {
    const mails = twoMails();
    mails[0]!.seen = true;
    await start(mails);
    await until(() => expect(seen(mails)).toEqual([true, true]));
    expect(channel.turns).toEqual(["second"]);
  });

  it("are found without switching on the extensions the server offers, with which some find nothing", async () => {
    const mails = twoMails();
    const { commands } = await start(mails, { offers: " ENABLE IMAP4rev2" });
    await until(() => expect(seen(mails)).toEqual([true, true]));
    expect(commands.filter((command) => command.startsWith("ENABLE"))).toEqual([]);
  });

  it("are handled with no connection open, as a turn can take longer than a server keeps a silent one", async () => {
    const open: number[] = [];
    channel.turn = async () => {
      await until(() => expect(connections.size).toBe(0));
      open.push(connections.size);
      return "the reply";
    };
    const mails = twoMails();
    await start(mails);
    await until(() => expect(seen(mails)).toEqual([true, true]));
    expect(open).toEqual([0, 0]);
  });

  it("are marked read when their turn fails too, and the next one is answered", async () => {
    channel.turn = async (text) => {
      if (text === "first") throw new Error("the model does not answer");
      return "the reply";
    };
    const mails = twoMails();
    await start(mails);
    await until(() => expect(seen(mails)).toEqual([true, true]));
    expect(channel.replies.map((reply) => reply.to)).toEqual(["bert@example.com"]);
  });

  it.each([
    ["refuses", "NO [NOPERM] not now"],
    ["is gone at", "hangs up"],
  ] as const)("get only their mark again, not their answer, when the server %s the first ones", async (_what, answer) => {
    let marks = 0;
    const mails = twoMails();
    const { commands } = await start(mails, { at: (command) => (/^UID STORE 1\b/.test(command) && ++marks <= 2 ? answer : undefined) });
    await until(() => expect(seen(mails)).toEqual([true, true]));
    await morePolls(commands);
    expect(marks).toBe(3);
    expect(channel.turns).toEqual(["first", "second"]);
  });

  // Some servers end the connection at a mail they cannot read. The next poll began at that mail again.
  it.each([
    ["refuses", "NO [SERVERBUG] cannot read it", "cannot read it"],
    ["hangs up at", "hangs up", "the connection was lost"],
    ["sends nothing of", "OK done", "it came without its text"],
  ] as const)("do not wait behind one the server %s, which the state names until its owner has read it", async (_what, answer, reason) => {
    const mails = twoMails();
    await start(mails, { at: (command) => (command.startsWith("UID FETCH 1 ") && isForText(command) ? answer : undefined) });
    await until(() => expect(seen(mails)).toEqual([false, true]));
    await until(() => expect(getChannelStatus("email")?.error).toContain(`the mail with UID 1 could not be fetched: ${reason}`));

    // Nor does the state change to and fro with every mail that is answered beside it.
    const shown: unknown[] = [];
    channel.turn = async () => { shown.push(getChannelStatus("email")?.running); return "the reply"; };
    mails.push({ uid: 3, from: "cleo@example.com", text: "third" });
    await until(() => expect(seen(mails)).toEqual([false, true, true]));
    expect(shown).toEqual([false]);
    expect(channel.turns).toEqual(["second", "third"]);

    mails[0]!.seen = true;
    await until(() => expect(getChannelStatus("email")).toMatchObject({ running: true, error: undefined }));
  });

  // The library makes `false` of a NIL. The text was asked for at every poll, and nobody heard of it; without its
  // header the mail was taken for one from nobody, and never looked at again.
  it.each([
    ["text", "BODY[]"],
    ["sender", "BODY[HEADER]<0>"],
  ] as const)("do not wait behind one for whose %s the server has only NIL, and the state names it", async (part, nil) => {
    const mails = twoMails();
    mails[0]!.nil = nil;
    await start(mails);
    await until(() => expect(seen(mails)).toEqual([false, true]));
    await until(() => expect(getChannelStatus("email")?.error).toContain(`the mail with UID 1 could not be fetched: it came without its ${part}`));
    expect(channel.turns).toEqual(["second"]);
  });

  it("are all answered, once, by a channel that loses the connection at every mark", async () => {
    const { commands } = await start(twoMails(), { at: (command) => (command.startsWith("UID STORE") ? "hangs up" : undefined) });
    await until(() => expect(getChannelStatus("email")?.error).toContain("the connection was lost while 2 answered mail(s) were marked as read"));
    await morePolls(commands);
    expect(channel.turns).toEqual(["first", "second"]);
  });

  it("stay unread when there is nothing to answer in them, and are not fetched again", async () => {
    const mails: Mail[] = [
      { uid: 1, from: "anna@example.com", text: "" },
      { uid: 2, from: "bert@example.com", text: "I am away until Monday.", headers: "Auto-Submitted: auto-replied\r\n" },
      { uid: 3, from: "cleo@example.com", text: "I am away until Monday.", headers: "Auto-Submitted: auto-generated\r\nIn-Reply-To: <1@example.com>\r\n" },
      { uid: 4, from: "dora@example.com", ...BREAKS },
      { uid: 5, from: "monitor@example.com", text: "The disk is full.", headers: "Auto-Submitted: auto-generated\r\n" },
      // Some mail servers mark such a report like the mail before, and it names no mail that it answers.
      { uid: 6, from: "mailer-daemon@example.com", text: "--b\r\n\r\nNo such user\r\n--b--\r\n", headers: "Auto-Submitted: auto-generated (failure)\r\nContent-Type: multipart/report; boundary=b\r\n" },
    ];
    const { commands } = await start(mails);
    await until(() => expect(seen(mails)).toEqual([false, false, false, false, true, false]));
    await morePolls(commands);
    expect(channel.turns).toEqual(["The disk is full."]);
    expect(commands.filter(isForText)).toHaveLength(6);
    expect(getChannelStatus("email")).toMatchObject({ running: true, error: undefined });
  });

  it("are answered although the server hangs up whenever it is asked for the sender of one of them", async () => {
    const mails: Mail[] = [...twoMails(), { uid: 3, from: "cleo@example.com", text: "third" }];
    await start(mails, { at: (command) => (/^UID FETCH [\d,]*\b2\b.*HEADER/.test(command) ? "hangs up" : undefined) });
    await until(() => expect(seen(mails)).toEqual([true, false, true]));
    expect(channel.turns).toEqual(["first", "third"]);
  });

  // The envelope, which holds the sender, holds every other address of the header too. A hundred mails with tens
  // of thousands of them took all the memory there is, and with it the whole gateway.
  it("cost no more than a piece of their header until it is known who sent them, whatever stands in it", async () => {
    const mails: Mail[] = [
      { uid: 1, from: "eve@example.net", text: "first", headers: `To: ${"a@example.com, ".repeat(20_000)}b@example.com\r\n` },
      { uid: 2, from: "anna@example.com", text: "second", headers: `To: ${"a@example.com, ".repeat(2_000)}b@example.com\r\n` },
    ];
    const { commands } = await start(mails);
    await until(() => expect(seen(mails)).toEqual([false, true]));
    await morePolls(commands);
    expect(channel.turns).toEqual(["second"]);
    const asked = commands.filter((command) => command.startsWith("UID FETCH")).map((command) => [command.split(" ")[2], /ENVELOPE|BODY\S+/.exec(command)?.[0].replace(/\)$/, "")]);
    expect(asked).toEqual([["1,2", "BODY.PEEK[HEADER]<0.131072>"], ["2", "BODY.PEEK[]"]]);
  });

  it("reach the assistant with the day they were sent, where they were sent, as they may have waited for long", async () => {
    // In the zone of the gateway's clock it is Tuesday, and her "tomorrow" was taken for Wednesday.
    const mails: Mail[] = [
      { uid: 1, from: "anna@example.com", text: "tomorrow", date: "Mon, 21 Dec 2026 17:30:00 -0800" },
      { uid: 2, from: "bert@example.com", text: "today", date: "the day before" },
      { uid: 3, from: "cleo@example.com", text: "now" },
    ];
    await start(mails);
    await until(() => expect(seen(mails)).toEqual([true, true, true]));
    expect(channel.messages).toEqual([
      "Subject: about tomorrow\nDate: Mon, 21 Dec 2026 17:30:00 -0800\n\ntomorrow",
      "Subject: about today\n\ntoday",
      "Subject: about now\n\nnow",
    ]);
  });

  it("are not the channel's own replies, which come back when the mailbox writes to itself", async () => {
    const mails: Mail[] = [{ uid: 1, from: "bot@example.com", text: "first" }];
    channel.onReply = ({ headers = {} }) => {
      const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
      mails.push({ uid: mails.length + 1, from: "bot@example.com", text: "the reply", headers: lines.join("") });
    };
    const { commands } = await start(mails);
    await until(() => expect(seen(mails)).toEqual([true, false]));
    await morePolls(commands);
    expect(channel.turns).toEqual(["first"]);
  });
});

describe("a stopped channel", () => {
  /** A turn on the first mail that lasts until it is told to finish. */
  function firstTurnWaits(): () => void {
    let finish: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    channel.turn = async (text) => {
      if (text === "first") await finished;
      return "the reply";
    };
    return finish;
  }

  it("still answers the mail whose turn runs and marks it read, takes no other, and polls no more", async () => {
    const finish = firstTurnWaits();
    const mails = twoMails();
    const { commands, stop } = await start(mails);
    await until(() => expect(channel.turns).toEqual(["first"]));
    await stop();
    finish();
    await until(() => expect(seen(mails)).toEqual([true, false]));
    await until(() => expect(commands.at(-1)).toBe("LOGOUT"));
    const sent = commands.length;
    await pause(100);
    expect(commands).toHaveLength(sent);
    expect(commands.filter((command) => command.startsWith("UID SEARCH"))).toHaveLength(1);
    expect(channel.turns).toEqual(["first"]);
    expect(channel.replies.map((reply) => reply.to)).toEqual(["anna@example.com"]);
    expect(getChannelStatus("email")?.running).toBe(false);
  });

  it("fetches no further mail when it was looking for one to answer", async () => {
    const mails: Mail[] = Array.from({ length: 20 }, (_, i) => ({ uid: i + 1, from: "anna@example.com", text: "" }));
    const { commands, stop } = await start(mails, {
      at: (command) => {
        if (command.startsWith("UID FETCH 3 ")) void stop();
        return undefined;
      },
    });
    await until(() => expect(commands.at(-1)).toBe("LOGOUT"));
    expect(commands.filter(isForText)).toHaveLength(3);
  });

  it.each([
    ["waits for a mail", undefined],
    ["is about to read it", 0],
    ["reads one that keeps the parser busy for good", 1_000],
  ])("leaves the mail server and its reader at once when it %s", async (_what, ms) => {
    let stopping = 0;
    const stopIt = (): void => { stopping = performance.now(); void stop(); };
    const text = "--b\r\nContent-Type: message/rfc822\r\nContent-Disposition: inline\r\n\r\n--b--\r\n";
    const { commands, stop } = await start([{ uid: 1, from: "anna@example.com", text, headers: "Content-Type: multipart/mixed; boundary=b\r\n" }], {
      at: (command) => {
        if (isForText(command)) {
          if (ms === undefined) stopIt();
          else setTimeout(stopIt, ms);
        }
        return undefined;
      },
    });
    await until(() => expect(commands.at(-1)).toBe("LOGOUT"));
    expect(performance.now() - stopping).toBeLessThan(5_000);
  });

  it("keeps the mail whose turn runs when it is started again, and the new one takes the next", async () => {
    const finish = firstTurnWaits();
    const mails = twoMails();
    const { stop, commands } = await start(mails);
    await until(() => expect(channel.turns).toEqual(["first"]));
    await stop();
    running.push((await startEmailChannel())!);
    await until(() => expect(seen(mails)).toEqual([false, true]));
    finish();
    await until(() => expect(seen(mails)).toEqual([true, true]));
    await morePolls(commands);
    expect(channel.turns).toEqual(["first", "second"]);
  });
});

describe("the state the channel shows", () => {
  const broken = (reason: string) => ({
    running: false,
    error: `Each of the last 3 polls of the inbox ended with an error; the channel keeps trying. Reason: ${reason}`,
  });

  it("is broken after three failed polls in a row, and running again once a poll works", async () => {
    // What it shows when the poll of that number begins. The third poll works, and the seventh.
    const shown: Array<{ running: boolean; error?: string }> = [];
    await start([], {
      at: (command) => {
        if (!command.startsWith("LOGIN")) return undefined;
        const { running: runs, error } = getChannelStatus("email")!;
        shown.push({ running: runs, error });
        return shown.length === 3 || shown.length >= 7 ? undefined : "NO [AUTHENTICATIONFAILED] Invalid credentials";
      },
    });
    await until(() => expect(shown.length).toBeGreaterThan(8));
    const works = { running: true, error: undefined };
    expect(shown.slice(0, 8)).toEqual([works, works, works, works, works, works, broken("Invalid credentials"), works]);
  });

  // The library answers `false` for the first and throws at the others. Taken for "no unread mail", the channel
  // would read nothing and show itself running.
  it.each([
    ["refuses", "NO [INUSE] try later", "the mail server refused the search for unread mails"],
    ["is gone at", "hangs up", "the connection was lost in the search for unread mails"],
    ["answers unreadably", "OK [COPYUID", "Failed to parse the server response for this command"],
  ] as const)("is broken when the server %s every search", async (_what, answer, reason) => {
    let searches = 0;
    const shown: Array<{ running?: boolean; error?: string }> = [];
    await start(twoMails(), {
      at: (command) => {
        if (command.startsWith("LOGIN") && searches === 3) shown.push({ running: getChannelStatus("email")?.running, error: getChannelStatus("email")?.error });
        return command.startsWith("UID SEARCH") && ++searches ? answer : undefined;
      },
    });
    await until(() => expect(shown).toEqual([broken(reason)]));
  });

  it("names the mail the connection was lost at, not the mark that was to be set next", async () => {
    // Two polls get no further than the login. The third one answers the first mail and loses the connection at
    // the second.
    let logins = 0;
    let shown: string | undefined;
    await start(twoMails(), {
      at: (command) => {
        if (command.startsWith("UID FETCH 2 ")) return "hangs up";
        if (!command.startsWith("LOGIN")) return undefined;
        if (++logins === 5) shown = getChannelStatus("email")?.error;
        return logins <= 2 ? "NO [UNAVAILABLE] try later" : undefined;
      },
    });
    await until(() => expect(shown).toBe(broken("the mail with UID 2 could not be fetched: the connection was lost").error));
  });

  it.each([
    ["fails", 3, undefined],
    ["works again", 4, broken("Invalid credentials").error],
  ] as const)("is left alone by a channel that was stopped during a poll, when that poll %s", async (_what, last, error) => {
    let logins = 0;
    const { commands, stop } = await start([], {
      at: (command) => {
        if (!command.startsWith("LOGIN")) return undefined;
        if (++logins === last) void stop();
        return logins <= 3 ? "NO [AUTHENTICATIONFAILED] Invalid credentials" : undefined;
      },
    });
    await until(() => expect(logins).toBe(last));
    await pause(100);
    expect(commands.filter((command) => command.startsWith("LOGIN"))).toHaveLength(last);
    expect(getChannelStatus("email")).toMatchObject({ running: false, error });
  });
});
