/**
 * Email channel adapter — IMAP polling + SMTP send.
 *
 * Requires optional peer dependencies:
 *   pnpm add imapflow mailparser nodemailer
 *
 * If those packages are not installed the channel logs a clear
 * installation hint and exits gracefully without crashing the gateway.
 *
 * Setup in starlingai.json:
 *   "channels": {
 *     "email": {
 *       "enabled": true,
 *       "imapHost": "imap.example.com",
 *       "imapPort": 993,
 *       "imapUser": "$EMAIL_USER",
 *       "imapPassword": "$EMAIL_PASSWORD",
 *       "smtpHost": "smtp.example.com",
 *       "smtpPort": 587,
 *       "smtpUser": "$EMAIL_USER",
 *       "smtpPassword": "$EMAIL_PASSWORD",
 *       "smtpFrom": "bot@example.com",
 *       "pollIntervalMs": 30000
 *     }
 *   }
 */
import { createHash } from "node:crypto";
import { getConfig } from "../config/loader.js";
import { getEffectiveChannelConfig } from "../credentials/channels.js";
import { listPairedSenders, pairSender } from "../credentials/pairings.js";
import { checkChannelIngress, checkDmPolicy, logPairingCode, resolveToken, getOrCreateChannelSession, recordChannelSenderRefused, runChannelTurn, type PolicyDecision } from "./base.js";
import { dispatchChannelTriggeredJob } from "./job-triggers.js";
import { MailReader, senderOf, type MailText } from "./mail-reader.js";
import { setChannelStopped, setChannelError, setChannelHealthCheck, setChannelRunning } from "./registry.js";
import { childLogger } from "../logger.js";
import { deliverWithRetry } from "./delivery.js";

const log = childLogger("channel:email");
const INSTALL_HINT = "Email channel requires: pnpm add imapflow mailparser nodemailer";

const PAIRING_CODE = Math.random().toString(36).slice(2, 10).toUpperCase();

/** Polls that fail in a row before the channel is shown as broken: one alone is often a server restarting. */
const FAILED_POLLS_SHOWN = 3;

/** Mails whose senders are asked for with one command. */
const SENDERS_AT_ONCE = 100;

/**
 * Bytes read of a mail's header to see who sent it. A mail that came through several big providers has 20 to 40 KB
 * of it. The envelope, which IMAP has for this, holds every address in the header: a hundred mails with tens of
 * thousands of them took all the memory there is, and with it the whole gateway, whoever had sent them.
 */
const HEADER_READ = 131_072;

/** Bytes read of a mail whose sender may only pair with the bot: enough to find "/pair CODE" in it. */
const PAIRING_READ = 65_536;

/** How long one visit to the inbox reads such mails. */
const PAIRING_MS = 10_000;

/** After this time a mail that could not be read gets its second and last try. */
const SECOND_TRY_MS = 300_000;

/** An unread mail, as far as a turn and its reply need it. `digest` is that of its source, as far as it was read. */
interface InboxMail { uid: number; digest: string; from: string; subject: string; date: string; text: string; messageId?: string }

/**
 * What the library hands out of a mail: what was asked for, nothing in the place of an empty part, and `false` where
 * the server has only NIL for it.
 */
interface FetchedMail { uid: number; headers?: Buffer | false; source?: Buffer | false }

/** What the channel remembers of an inbox: its mails by UID, as long as the server keeps to its numbering. */
interface InboxMemory {
  /** The UIDVALIDITY of the numbering. */
  numbering: unknown;
  /** Given to a turn, or holding nothing to answer, or from nobody in particular. They are not looked at again. */
  taken: Set<number>;
  /** From somebody who may not write to the bot. They are looked at again once the rules may have changed. */
  keptOut: Set<number>;
  /** From somebody who may only pair with the bot, and not read yet, each with that address. */
  strangers: Map<number, string>;
  /** Not looked at before this time, or before the rules may have changed: its sender is over their limit, or it could not be read. */
  waiting: Map<number, number>;
  /** Handled, but the server has not confirmed the read mark yet. */
  unmarked: Set<number>;
  /** It did not take the last one. */
  marksFailed: boolean;
  /**
   * Every mail given to a turn, by the digest of its source, with the memory it was taken in. That one is not kept
   * for this: where the server numbers its mails anew at every login, there is another one for every visit.
   */
  given: Map<string, WeakRef<InboxMemory>>;
  /** The server could not hand them out, each with the reason. The one asked for longest ago stands first. */
  unfetched: Map<number, Error>;
  /** Every mail that could not be read, by the digest of its source, with the time of its next try. */
  unreadable: Map<string, number>;
}

/** One visit to an inbox. */
interface Visit {
  client: any;
  inbox: InboxMemory;
  /** The senders it found over their limit, with the time from which they may be answered. */
  overLimit: Map<string, number>;
}

// By mailbox. Kept for the process, not for one start of the channel: a reloaded channel polls while the turn
// its predecessor had begun still runs, and would answer that mail a second time.
const inboxMemory = new Map<string, InboxMemory>();
const rulesMayHaveChanged = (): void => inboxMemory.forEach(({ keptOut, strangers, waiting }) => { keptOut.clear(); strangers.clear(); waiting.clear(); });

// Module-level ref for outbound email — set when channel starts, cleared on stop
let _sendMail: ((to: string, subject: string, text: string) => Promise<import("./delivery.js").DeliveryResult>) | null = null;

export type EmailStopFn = () => Promise<void>;

export async function startEmailChannel(): Promise<EmailStopFn | null> {
  const config = getConfig();
  const emailConfig = getEffectiveChannelConfig("email", config.channels.email);

  if (!emailConfig.enabled) return null;

  const imapHost = resolveToken(emailConfig.imapHost);
  const imapUser = resolveToken(emailConfig.imapUser);
  const imapPassword = resolveToken(emailConfig.imapPassword);
  const smtpHost = resolveToken(emailConfig.smtpHost);
  const smtpUser = resolveToken(emailConfig.smtpUser);
  const smtpPassword = resolveToken(emailConfig.smtpPassword);
  const smtpFrom = emailConfig.smtpFrom ?? imapUser;
  const smtpPort = emailConfig.smtpPort ?? 587;
  const imapPort = emailConfig.imapPort ?? 993;
  const pollIntervalMs = emailConfig.pollIntervalMs ?? 30_000;
  // Mail programs write an address in capitals or small letters as they like.
  const senderRules = { ...emailConfig, allowFrom: emailConfig.allowFrom.map((address) => address.toLowerCase()) };

  if (!imapHost || !imapUser || !imapPassword || !smtpHost || !smtpUser || !smtpPassword) {
    setChannelError("email", "Email channel enabled but IMAP/SMTP credentials are incomplete");
    return null;
  }

  // Dynamic imports — degrade gracefully if packages are not installed
   
  let ImapFlowCtor: any;
   
  let mailReader: MailReader;
   
  let nodemailer: any;

  try {
    ImapFlowCtor = (await import("imapflow" as string)).ImapFlow;
  } catch {
    const msg = `${INSTALL_HINT} — imapflow not found`;
    log.error(msg);
    setChannelError("email", msg);
    return null;
  }

  try {
    mailReader = new MailReader();
  } catch {
    const msg = `${INSTALL_HINT} — mailparser not found`;
    log.error(msg);
    setChannelError("email", msg);
    return null;
  }

  try {
    nodemailer = await import("nodemailer" as string);
  } catch {
    const msg = `${INSTALL_HINT} — nodemailer not found`;
    log.error(msg);
    setChannelError("email", msg);
    return null;
  }

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    auth: { user: smtpUser, pass: smtpPassword },
  });

  async function sendReply({ from, subject, messageId }: InboxMail, text: string): Promise<void> {
    await deliverWithRetry(
      () => transporter.sendMail({
        from: smtpFrom,
        to: from,
        subject: subject.startsWith("Re:") ? subject : `Re: ${subject}`,
        // Mail programs show the reply below the mail it answers.
        inReplyTo: messageId,
        references: messageId,
        text,
        headers: { "Auto-Submitted": "auto-replied" },
      }).then(() => undefined),
      text,
      { channel: "email" },
    );
  }

  // Expose outbound email at module level for tool use.
  // SEC-106: the TOOL path sends exactly ONCE (maxAttempts 1) — an agent-
  // initiated mail is an irreversible external mutation, and a blind SMTP
  // retry after a connection lost post-DATA can deliver duplicate copies
  // beneath a single effect receipt. Channel notifications (approvals,
  // replies) keep their own retry policy; only tool sends are single-shot.
  // The DeliveryResult is RETURNED so the caller can report delivery
  // honestly instead of assuming success.
  _sendMail = async (to: string, subject: string, text: string) =>
    deliverWithRetry(
      () => transporter.sendMail({ from: smtpFrom, to, subject, text }).then(() => undefined),
      text,
      { channel: "email", maxAttempts: 1 },
    );

  /**
   * A connection to the mailbox, with a listener for its errors: imapflow reports a connection lost
   * between two commands as an event, and unheard it ends the gateway.
   */
  function newImapClient() {
    const client = new ImapFlowCtor({
      host: imapHost,
      port: imapPort,
      secure: imapPort === 993,
      auth: { user: imapUser, pass: imapPassword },
      logger: false,
      // imapflow switches on every extension a server offers, IMAP4rev2 among them, and with that on some
      // servers answer each SEARCH with an empty list: no mail would ever count as unread.
      disableAutoEnable: true,
    });
    client.on("error", (err: unknown) => log.warn({ err }, "IMAP connection lost"));
    return client;
  }

  /** What becomes of a mail by the channel's rules: an answer, the pairing its sender sent the code for, or nothing. */
  function decide({ from, text }: InboxMail): PolicyDecision {
    const decision = senderDecision(from);
    if (decision !== "pair") return decision;
    return /^\s*\/pair\s+(\S+)/i.exec(text)?.[1]?.toUpperCase() === PAIRING_CODE ? "pair" : "deny";
  }

  /** Whether this sender may write to the bot, may pair with it, or neither. */
  function senderDecision(from: string): PolicyDecision {
    return checkDmPolicy(from.toLowerCase(), senderRules, new Set(listPairedSenders("email")));
  }

  let stopped = false;
  let pollHandle: ReturnType<typeof setTimeout> | null = null;
  let failedPolls = 0;
  let shownBroken = false;

  /**
   * One visit to the inbox: fetches the oldest unread mail that is not taken yet, and sets the read marks that
   * are due. It has a connection of its own and closes it before the mail is handled: a turn can take many
   * minutes, a server drops a connection that is silent for so long, and imapflow sends no other command, the
   * read mark included, while a FETCH is still being read. `problem` is what went wrong in the visit, or in an
   * earlier one with a mail that is still unread.
   */
  async function visitInbox(): Promise<{ inbox: InboxMemory; mail?: InboxMail; problem?: unknown }> {
    const client = newImapClient();
    try {
      await client.connect();
      const lock = await client.getMailboxLock("INBOX");
      try {
        const inbox = rememberInbox(`${imapUser}@${imapHost}:${imapPort}`, client.mailbox.uidValidity);
        const visit: Visit = { client, inbox, overLimit: new Map() };
        // A server can hang up every time it is asked for a certain mail, or for the marks. So whatever failed
        // at an earlier visit comes last: it used to keep the channel from every mail behind it. Otherwise the
        // marks come first. A mail can take long to read, and a restart meanwhile would find an answered one unread.
        let notMarked = inbox.marksFailed ? undefined : await setMarks(visit);
        let notSearched: Error | undefined;
        let unread: number[] = [];
        // A stopped channel comes only to mark the mail it was still answering.
        if (!isOver(visit)) {
          // The library answers `false` when the server refuses the search, and throws when no answer came or
          // it could not be read. The visit goes on either way: the marks may still be due.
          const found: number[] | false | Error = await client.search({ seen: false }, { uid: true })
            .catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
          if (Array.isArray(found)) {
            unread = found.filter((uid) => !inbox.taken.has(uid) && !inbox.keptOut.has(uid) && (inbox.waiting.get(uid) ?? 0) <= Date.now());
            // One that its owner has read or removed meanwhile is no problem any more.
            for (const uid of inbox.unfetched.keys()) if (!unread.includes(uid)) inbox.unfetched.delete(uid);
          } else {
            notSearched = !client.usable ? new Error("the connection was lost in the search for unread mails")
              : found || new Error("the mail server refused the search for unread mails");
          }
        }

        const failedBefore = [...inbox.unfetched.keys()].filter((uid) => unread.includes(uid));
        const inTurn = unread.filter((uid) => !failedBefore.includes(uid));
        let mail = await nextMail(visit, inTurn.filter((uid) => !inbox.strangers.has(uid)), SENDERS_AT_ONCE);
        if (client.usable) notMarked = await setMarks(visit);
        // Of the strangers' mails the newest comes first: there is a new code to pair with at every start.
        mail ??= await nextMail(visit, failedBefore, 1) ?? await nextPairing(visit, [...inTurn.reverse(), ...failedBefore]);
        return { inbox, mail, problem: notSearched ?? notMarked ?? [...inbox.unfetched.values()][0] };
      } finally {
        lock.release();
      }
    } finally {
      mailReader.close();
      await client.logout().catch(() => undefined);
    }
  }

  /** Marks the answered mails as read. Answers what went wrong, if anything did: the marks stay due then. */
  async function setMarks({ client, inbox }: Visit): Promise<Error | undefined> {
    const due = [...inbox.unmarked];
    if (due.length === 0) return undefined;
    // The library answers `false` for a mark the server did not take.
    inbox.marksFailed = !(await client.messageFlagsAdd(due, ["\\Seen"], { uid: true }));
    if (inbox.marksFailed) {
      return new Error(client.usable ? `the mail server did not mark ${due.length} answered mail(s) as read` : `the connection was lost while ${due.length} answered mail(s) were marked as read`);
    }
    due.forEach((uid) => inbox.unmarked.delete(uid));
    return undefined;
  }

  /**
   * Goes through these mails up to the first that is to be answered, and remembers the others. The senders are
   * fetched first, `atOnce` of them with one command: of a mail from somebody who may not write to the bot,
   * nothing else is read.
   */
  async function nextMail(visit: Visit, uids: number[], atOnce: number): Promise<InboxMail | undefined> {
    for (let next = 0; next < uids.length; next += atOnce) {
      if (isOver(visit)) return undefined;
      const some = uids.slice(next, next + atOnce);
      const senders = await fetchPart(visit, some, "sender", { bodyParts: [{ key: "HEADER", maxLength: HEADER_READ }] },
        (mail) => ("headers" in mail && mail.headers !== false ? senderOf(mail.headers ?? Buffer.alloc(0), HEADER_READ) : undefined));
      for (const uid of some) {
        if (isOver(visit)) return undefined;
        const sender = senders.get(uid);
        if (!sender) continue;
        if ("unclear" in sender) {
          // Not on `open` either: whoever wrote the mail may have put somebody else there to get the reply.
          log.info({ uid, line: sender.line }, `Email left unread: nobody can tell for certain who sent it, as ${sender.unclear}`);
          visit.inbox.taken.add(uid);
          continue;
        }
        const decision = senderDecision(sender.address);
        if (decision === "deny") keepOut(visit, uid, sender.address);
        else if (decision === "pair") visit.inbox.strangers.set(uid, sender.address);
        else {
          const mail = await takeUp(visit, uid, sender.address, true);
          if (mail) return mail;
        }
      }
    }
    return undefined;
  }

  /**
   * Goes through those of these mails whose senders may only pair with the bot, up to one that holds the code.
   * Anybody can send such mails, and some that take long to read. So they come after all others and get only a few
   * seconds of a visit: the next one looks for mails of the others first.
   */
  async function nextPairing(visit: Visit, uids: number[]): Promise<InboxMail | undefined> {
    const until = Date.now() + PAIRING_MS;
    for (const uid of uids) {
      const from = visit.inbox.strangers.get(uid);
      if (from === undefined) continue;
      if (isOver(visit) || Date.now() > until) return undefined;
      visit.inbox.strangers.delete(uid);
      const mail = await takeUp(visit, uid, from, { maxLength: PAIRING_READ });
      if (mail) return mail;
    }
    return undefined;
  }

  function isOver({ client }: Visit): boolean {
    return stopped || !client.usable;
  }

  /** Nobody is told: anybody can write any address into a mail, and that is where the answer would go. */
  function keepOut({ inbox }: Visit, uid: number, from: string): void {
    log.info({ uid, from }, "Email left unread: its sender may not write to the bot");
    inbox.keptOut.add(uid);
  }

  /** Reads a mail and returns it if it is to be answered now. If not, the inbox remembers what became of it. */
  async function takeUp(visit: Visit, uid: number, from: string, asFarAs: true | { maxLength: number }): Promise<InboxMail | undefined> {
    const { inbox, overLimit } = visit;
    const sender = from.toLowerCase();
    if (!overLimit.has(sender)) {
      const mail = await readMail(visit, uid, from, asFarAs);
      // The channel that took over goes by the present rules, and looks no more at a mail kept out here.
      if (!mail || stopped) return undefined;
      const decision = decide(mail);
      if (decision === "deny") {
        keepOut(visit, uid, from);
        return undefined;
      }
      // A code that was wrong holds no question for the assistant once its sender has paired with the right one.
      const answerable = decision === "pair" || !/^(\/pair\s+\S+)?$/i.test(mail.text);
      if (!answerable || givenBefore(inbox, mail)) {
        if (answerable) inbox.unmarked.add(uid);
        else log.info({ uid }, "Email left unread: it has nothing to answer, or is an automatic reply or a bounce");
        inbox.taken.add(uid);
        return undefined;
      }
      const { allowed, retryAfterMs = 0 } = checkChannelIngress("email", sender, senderRules);
      if (allowed) return mail;
      overLimit.set(sender, Date.now() + retryAfterMs);
    }
    // A mail over its sender's limit is not lost, it waits. So do the sender's others, and are not read before.
    inbox.waiting.set(uid, overLimit.get(sender)!);
    return undefined;
  }

  /** Reads one mail, if the server hands it out. Without a text there is nothing in it to answer. */
  async function readMail(visit: Visit, uid: number, from: string, asFarAs: true | { maxLength: number }): Promise<InboxMail | undefined> {
    const { inbox } = visit;
    const source = (await fetchPart(visit, [uid], "text", { source: asFarAs }, (mail) => mail.source || undefined)).get(uid);
    if (!source || stopped) return undefined;
    const digest = createHash("sha256").update(source).digest("hex");
    const nextTry = inbox.unreadable.get(digest);
    if (nextTry !== undefined && nextTry > Date.now()) {
      inbox.waiting.set(uid, nextTry);
      return undefined;
    }
    let read: MailText;
    try {
      read = await mailReader.read(source);
    } catch (err) {
      if (stopped) return undefined;
      // A fault of the mail and not of the server, so the inbox does not count as broken. Or the system ended the
      // reader, as it does when memory runs short: so there is a second try.
      log.warn({ err, uid }, nextTry === undefined ? "Email cannot be read, and is tried once more later" : "Email cannot be read, and is left unread");
      inbox.unreadable.set(digest, nextTry === undefined ? Date.now() + SECOND_TRY_MS : Infinity);
      inbox.waiting.set(uid, inbox.unreadable.get(digest)!);
      return undefined;
    }
    return {
      uid,
      digest,
      from,
      subject: read.subject || "(no subject)",
      date: Number.isNaN(Date.parse(read.date)) ? "" : read.date,
      text: isAutomaticMail(read) ? "" : read.text,
      messageId: read.messageId,
    };
  }

  /**
   * One part of these mails, by UID: what `take` makes of each mail as it comes in, so that not all of them are
   * there at once. A mail that comes without it is remembered with the reason. So is every mail that was asked for
   * together with one the server hangs up at, and each is asked for alone next time.
   */
  async function fetchPart<Part>({ client, inbox }: Visit, uids: number[], part: "sender" | "text", query: object, take: (mail: FetchedMail) => Part | undefined): Promise<Map<number, Part>> {
    const parts = new Map<number, Part>();
    let failure: unknown = new Error(`it came without its ${part}`);
    try {
      for await (const mail of client.fetch(uids, query, { uid: true }) as AsyncIterable<FetchedMail>) {
        const taken = take(mail);
        if (taken !== undefined) parts.set(mail.uid, taken);
      }
    } catch (err) {
      failure = err;
    }
    for (const uid of uids) {
      inbox.unfetched.delete(uid);
      if (!parts.has(uid)) inbox.unfetched.set(uid, new Error(`the mail with UID ${uid} could not be fetched: ${imapReason(failure)}`));
    }
    return parts;
  }

  /** Answers one mail. */
  async function handleMail(mail: InboxMail): Promise<void> {
    const { from, subject, date, text } = mail;
    log.info({ from, subject }, "Email received");

    // Everything about one message happens inside this try, opening its session included: a
    // throw there used to leave the poll loop, so the message stayed unseen, was fetched first
    // on every later poll, and no mail after it was ever read. Whatever happens, the message
    // counts as handled, is marked seen at the next visit, and the next one is read.
    try {
      if (decide(mail) === "pair") {
        pairSender("email", from.toLowerCase());
        rulesMayHaveChanged();
        await sendReply(mail, "Paired successfully. How can I help?");
        return;
      }
      const opened = await getOrCreateChannelSession("email", from);
      if ("refused" in opened) {
        // A sender that may not be served gets no reply; the message is handled.
        recordChannelSenderRefused("email", from, opened.refused);
      } else {
        const triggeredJob = await dispatchChannelTriggeredJob({ channel: "email", senderId: from, text: text.trim() });
        if (triggeredJob.matched) {
          if (triggeredJob.responseText) {
            await sendReply(mail, triggeredJob.responseText);
          }
        } else {
          // A mail may have waited for days, and its "tomorrow" is that of the day it was sent, where it was sent.
          const response = await runChannelTurn(opened.sessionId, `Subject: ${subject}${date && `\nDate: ${date}`}\n\n${text}`);
          await sendReply(mail, response);
        }
      }
    } catch (err) {
      log.error({ err, from }, "Email turn failed");
    }
  }

  /** Handles the unread mails one after the other, the oldest first, until there is none left. */
  async function pollOnce(): Promise<void> {
    for (;;) {
      const { inbox, mail, problem } = await visitInbox();
      // Not only once the poll is over: the mails that waited for the server may keep it busy for hours.
      if (!problem && shownBroken && !stopped) {
        log.info("The inbox can be read again");
        shownBroken = false;
        setChannelRunning("email", stop);
      }
      if (!mail) {
        if (problem) throw problem;
        return;
      }
      // Checked and claimed without a pause in between: a stopped channel and the one that replaced it can
      // both have fetched this mail.
      if (stopped) return;
      if (inbox.taken.has(mail.uid) || givenBefore(inbox, mail)) continue;
      inbox.taken.add(mail.uid);
      inbox.given.set(mail.digest, new WeakRef(inbox));
      await handleMail(mail);
      inbox.unmarked.add(mail.uid);
    }
  }

  function pollFailed(err: unknown): void {
    log.warn({ err }, "IMAP poll error");
    failedPolls += 1;
    if (failedPolls < FAILED_POLLS_SHOWN || stopped) return;
    shownBroken = true;
    setChannelError("email", `Each of the last ${failedPolls} polls of the inbox ended with an error; the channel keeps trying. Reason: ${imapReason(err)}`);
  }

  async function schedulePoll(): Promise<void> {
    if (stopped) return;
    try {
      await pollOnce();
      failedPolls = 0;
    } catch (err) {
      pollFailed(err);
    }
    if (!stopped) pollHandle = setTimeout(() => void schedulePoll(), pollIntervalMs);
  }

  rulesMayHaveChanged();
  void schedulePoll();

  setChannelHealthCheck("email", async () => {
    const client = newImapClient();
    try {
      await Promise.race([
        client.connect().then(() => client.logout()),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("IMAP connect timeout")), 8000)
        ),
      ]);
      return { healthy: true };
    } catch (err) {
      return { healthy: false, error: String(err) };
    }
  });

  log.info({ imapHost, pollIntervalMs }, "Email channel started");
  logPairingCode("Email", emailConfig, PAIRING_CODE);

  const stop: EmailStopFn = async () => {
    stopped = true;
    if (pollHandle) clearTimeout(pollHandle);
    // It can be busy with a mail for long, and would go on when the gateway is gone.
    mailReader.close();
    _sendMail = null;
    setChannelStopped("email");
  };

  setChannelRunning("email", stop);
  return stop;
}

/**
 * Send an email using the running email channel's SMTP transporter.
 * Callable from tools — requires the email channel to be started.
 */
export async function sendEmailMessage(
  to: string,
  subject: string,
  text: string,
): Promise<{ ok: boolean; error?: string; dispatchUncertain?: boolean }> {
  if (!_sendMail) return { ok: false, error: "Email channel not running or not configured" };
  try {
    // SEC-106: deliverWithRetry never throws — it returns a DeliveryResult.
    // The old code discarded it and reported ok:true even when every attempt
    // failed and the mail was dead-lettered; the result is now the truth.
    const delivery = await _sendMail(to, subject, text);
    if (delivery.delivered) return { ok: true };
    // Classify whether the failed send may still have been accepted by the
    // server (timeout / connection lost after dispatch) — the effect receipt
    // must record `unknown`, not a confident "did not happen".
    const error = delivery.error ?? "delivery failed";
    const dispatchUncertain = /ETIMEDOUT|ESOCKET|ECONNRESET|EPIPE|timeout|socket close/i.test(error);
    return { ok: false, error: `${error} (message dead-lettered after ${delivery.attempts} attempt${delivery.attempts === 1 ? "" : "s"})`, ...(dispatchUncertain ? { dispatchUncertain: true } : {}) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The memory of a mailbox, a new one when the server has numbered its mails anew. Some servers do that at every
 * login, and the same mail was answered again at every poll. So the mails given to a turn are handed on, those
 * that could not be read, and the ones that could not be fetched too, as a mail may well get its number again.
 * If another mail has that number now, it is only fetched later than it would be.
 */
function rememberInbox(mailbox: string, numbering: unknown): InboxMemory {
  const known = inboxMemory.get(mailbox);
  if (known && known.numbering === numbering) return known;
  const inbox: InboxMemory = {
    numbering, taken: new Set(), keptOut: new Set(), strangers: new Map(), waiting: new Map(), unmarked: new Set(), marksFailed: false,
    given: known?.given ?? new Map(), unfetched: known?.unfetched ?? new Map(), unreadable: known?.unreadable ?? new Map(),
  };
  inboxMemory.set(mailbox, inbox);
  return inbox;
}

/**
 * Whether the mail was given to a turn under a number it no longer has. Another mail with the very same source
 * is a mail of its own as long as the numbering holds.
 */
function givenBefore(inbox: InboxMemory, { digest }: InboxMail): boolean {
  return inbox.given.has(digest) && inbox.given.get(digest)?.deref() !== inbox;
}

/** Why an IMAP command failed, in the server's words if it gave any: the library says "Command failed". */
function imapReason(err: unknown): string {
  const { responseText, reason, code, message } = (err ?? {}) as { responseText?: string; reason?: string; code?: string; message?: string };
  return responseText || reason || (code === "NoConnection" ? "the connection was lost" : message) || String(err);
}

/**
 * Whether a mail says of itself that it is an automatic reply (RFC 3834), as the replies of this channel do, or
 * a mail server's report about another one. A mail its owner sent from this very mailbox gets its reply back into
 * it, and answering that one, or the reply of another automatic mailbox, would never end. Exchange marks its
 * out-of-office notices as "auto-generated", as programs do that mail on their own account: only a reply names the
 * mail it answers.
 */
function isAutomaticMail({ autoSubmitted, isReply, isReport }: MailText): boolean {
  return isReport || /^auto-replied\b/i.test(autoSubmitted) || (/^auto-/i.test(autoSubmitted) && isReply);
}
