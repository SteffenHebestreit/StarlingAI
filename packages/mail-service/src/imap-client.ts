import { setTimeout as pause } from "node:timers/promises";
import { HTTPException } from "hono/http-exception";
import { ImapFlow, type FetchMessageObject, type FetchQueryObject, type ListResponse } from "imapflow";
import { GmailQueryParser } from "./query-parser.js";
import { log } from "./logger.js";
import type { MailAccountConfig } from "./types.js";
import type { RawMailMessage } from "./email-parser.js";

/**
 * Largest result set we will envelope-scan to order by date before picking the
 * newest N. Measured ~0.24 ms/message against a live Strato mailbox, so this cap
 * bounds the pre-pass at roughly 2-3 s — comfortably inside the 20 s tool timeout
 * even on a slow link. Past it we fall back to UID order and log that we did.
 */
const PREPASS_MAX_UIDS = 10_000;

/** Longest a move or a delete waits for an earlier one of the same mail, which may hang on a silent server. */
const LONGEST_WAIT_MS = 60_000;

/** Bytes read of a mail's text for the 240 letters of it that a listing shows. All of it was read, whatever its length. */
const PREVIEW_BYTES = 32 * 1024;

/** Letters of an address list or a subject in a listing. How long they are, the sender decides. */
const LISTED_LETTERS = 1_000;

/** Longest a finished request waits for the server's answer to its goodbye. */
const GOODBYE_MS = 3_000;

/** The mails being moved or deleted at the moment, each with the last request for it. */
const inWork = new Map<string, Promise<unknown>>();

interface MailboxInfo {
  path: string;
  name: string;
  specialUse: string | null;
  delimiter: string;
}

/** Lightweight search result built from envelope + bodyStructure, NOT full RFC822. */
export interface MailSearchSummary {
  accountId: string;
  mailbox: string;
  uid: number;
  messageId: string;
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: string;
  attachmentCount: number;
  textPreview: string;
}

/**
 * What a search covered in one mailbox. A listing holds at most `limit` messages; without the
 * totals, an agent shown 50 of 570 messages reported "the mailbox holds 48".
 */
export interface MailboxSearchCount {
  accountId: string;
  mailbox: string;
  /** Messages the query matched, of which the listing shows the newest. */
  matched: number;
  /** Messages the mailbox holds, as the server reports it; null when it did not say. */
  exists: number | null;
}

interface BodyNode {
  part?: string;
  type?: string;
  encoding?: string;
  disposition?: string;
  dispositionParameters?: Record<string, string> | null;
  parameters?: Record<string, string> | null;
  childNodes?: BodyNode[];
}

type EnvelopeAddress = { name?: string | null; address?: string | null };

/** Format envelope addresses to match the existing display form: `"Name" <addr>`
 *  (RFC-quoted display name), or just the bare address when there is no real name. */
function formatEnvelopeAddresses(addresses?: EnvelopeAddress[] | null): string {
  return (addresses ?? [])
    .map((a) => {
      const name = (a.name ?? "").trim();
      const addr = (a.address ?? "").trim();
      if (!addr) return "";
      return name && name !== addr ? `"${name}" <${addr}>` : addr;
    })
    .filter(Boolean)
    .join(", ");
}

/** Walk leaf parts of a bodyStructure tree (no childNodes). */
function bodyLeaves(node?: BodyNode | null): BodyNode[] {
  if (!node) return [];
  if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
    return node.childNodes.flatMap(bodyLeaves);
  }
  return [node];
}

/** First text/plain leaf, falling back to the first text/html leaf, for the preview. */
function firstTextLeaf(node?: BodyNode | null): BodyNode | null {
  const leaves = bodyLeaves(node);
  return (
    leaves.find((l) => (l.type ?? "").toLowerCase() === "text/plain") ??
    leaves.find((l) => (l.type ?? "").toLowerCase() === "text/html") ??
    null
  );
}

/**
 * Count attachments the way simpleParser did (verified against the live inbox):
 * any leaf with disposition=attachment OR a filename, plus every non-text /
 * non-multipart leaf (catches inline signature images AND a disposition=attachment
 * .ics, while excluding the text body parts).
 */
function countAttachmentLeaves(node?: BodyNode | null): number {
  let n = 0;
  for (const leaf of bodyLeaves(node)) {
    const type = (leaf.type ?? "").toLowerCase();
    if (type.startsWith("multipart/")) continue;
    const hasFilename = Boolean(leaf.dispositionParameters?.["filename"] ?? leaf.parameters?.["name"]);
    if ((leaf.disposition ?? "").toLowerCase() === "attachment" || hasFilename) { n += 1; continue; }
    if (type.startsWith("text/")) continue; // body part, not an attachment
    n += 1; // image/pdf/application/etc — incl. inline images
  }
  return n;
}

/**
 * Refuses a search for every message that found none in a mailbox the server says holds some.
 *
 * That is the server's search failing, not an empty mailbox — and returned as an empty result it
 * reads as one: the agent told the user their 570-message INBOX was empty (2026-10-17, Strato with
 * IMAP4rev2 enabled). A narrower query matching nothing is an ordinary answer and passes.
 */
export function assertSearchConsistent(mailbox: string, imapQuery: Record<string, unknown>, found: number, exists: number | undefined): void {
  const everything = imapQuery["all"] === true && Object.keys(imapQuery).length === 1;
  if (everything && found === 0 && typeof exists === "number" && exists > 0) {
    throw new Error(`The mail server's search found no messages in ${mailbox}, which holds ${exists} — its search is not working, so the mailbox could not be read.`);
  }
}

/** Map a MIME charset label to a Node Buffer encoding, defaulting to utf8. */
function normalizeCharset(cs?: string): BufferEncoding {
  const c = (cs ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""); // "utf-8" → "utf8"
  if (c === "utf8" || c === "") return "utf8";
  if (c === "usascii" || c === "ascii") return "ascii";
  if (c === "latin1" || c === "iso88591" || c === "88591") return "latin1";
  if (c === "utf16le" || c === "ucs2" || c === "utf16") return "utf16le";
  return "utf8"; // unknown label (windows-1252, iso-8859-15, …): best-effort, no extra dep
}

/** Transfer-decode a fetched body part to text (base64 / quoted-printable / raw), applying the part charset. */
function decodeBodyPart(buf: Buffer, encoding?: string, charset?: string): string {
  const enc = (encoding ?? "").toLowerCase();
  const cs = normalizeCharset(charset);
  if (enc === "base64") return Buffer.from(buf.toString("ascii"), "base64").toString(cs);
  if (enc === "quoted-printable") {
    // Read as latin1 so every raw octet maps 1:1, strip soft line breaks, rebuild the
    // raw byte stream, then decode with the real charset. Decoding as utf8 up front
    // (the old path) mojibaked every multi-byte char (e.g. "caf=C3=A9" → garbage).
    const s = buf.toString("latin1").replace(/=\r?\n/g, "");
    const bytes: number[] = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(s.substr(i + 1, 2))) {
        bytes.push(parseInt(s.substr(i + 1, 2), 16));
        i += 2;
      } else {
        bytes.push(s.charCodeAt(i) & 0xff);
      }
    }
    return Buffer.from(bytes).toString(cs);
  }
  return buf.toString(cs);
}

function previewText(raw: string, isHtml: boolean): string {
  return (isHtml ? withoutTags(raw) : raw).replace(/\s+/g, " ").trim().slice(0, 240);
}

/**
 * What a reader sees of an HTML text: no tags, comments, style sheets or scripts, and nothing of one that the cut at
 * PREVIEW_BYTES left open. It never looks back: a pattern that searched each "<" of a long row of them for its ">" took
 * the square of its length.
 */
function withoutTags(html: string): string {
  let text = "";
  let at = 0;
  while (at < html.length) {
    const start = html.indexOf("<", at);
    if (start < 0) return text + html.slice(at);
    text += html.slice(at, start);
    // As in a browser, "5 < 6" opens nothing.
    if (!/[a-z/!?]/i.test(html.charAt(start + 1))) {
      text += "<";
      at = start + 1;
      continue;
    }
    const unread = /^<(style|script)(?![\w-])/i.exec(html.slice(start, start + 8))?.[1];
    const ending = html.startsWith("<!--", start) ? /-->/g : unread ? new RegExp(`(?=</${unread})`, "gi") : />/g;
    ending.lastIndex = start + 1;
    if (!ending.test(html)) return text;
    text += " ";
    at = ending.lastIndex;
  }
  return text;
}

/** A text for a listing, cut where it is longer than anybody reads. */
function listed(text: string): string {
  return text.length > LISTED_LETTERS ? `${text.slice(0, LISTED_LETTERS)}…` : text;
}

/** A folder as the server lists it. */
type MailboxEntry = Pick<ListResponse, "path" | "pathAsListed" | "name" | "specialUse" | "specialUseSource" | "flags" | "delimiter">;

/** The trees a server keeps its folders in, each by its prefix: the account's own, other people's, and public ones. */
type Namespaces = Partial<Record<"personal" | "other" | "shared", Array<{ prefix: string }> | false>>;

interface MoveResult {
  destination: string;
}

interface DeleteResult {
  deleted: boolean;
  movedToTrash: boolean;
  destination?: string;
}

interface MailboxDeleteResult {
  deleted: boolean;
  path: string;
}

export class MailAccountClient {
  private client: ImapFlow | null = null;
  private mailboxList: MailboxEntry[] = [];
  /** Whether the server answered the last command with a refusal, NO or BAD. */
  private refused = false;
  /** Whether the connection is kept for more to come (onOneConnection). */
  private kept = false;
  private farewell: NodeJS.Timeout | undefined;

  constructor(private readonly account: MailAccountConfig) {}

  /**
   * Does all of `work` on one connection. Each mail of a batch logged in and out for itself: with 20 to 40 of them
   * that took longer than the gateway waits, and a move that was still going on was reported as failed.
   */
  async onOneConnection<T>(work: () => Promise<T>): Promise<T> {
    this.kept = true;
    try {
      return await work();
    } finally {
      this.kept = false;
      await this.disconnect();
    }
  }

  async listMailboxes(): Promise<MailboxInfo[]> {
    await this.connect();
    try {
      return this.mailboxList.map((mailbox) => ({
        path: mailbox.path,
        name: mailbox.name,
        specialUse: mailbox.specialUse ?? null,
        delimiter: mailbox.delimiter,
      }));
    } finally {
      await this.disconnect();
    }
  }

  async search(query: string, mailboxes: string[] = [], limit = 50): Promise<RawMailMessage[]> {
    await this.connect();
    try {
      const results: RawMailMessage[] = [];
      const seen = new Set<string>();

      for (const { mailbox, imapQueries } of this.searchesFor(query, mailboxes)) {
        for (const imapQuery of imapQueries) {
          const messages = await this.fetchFromMailbox(mailbox, imapQuery, limit);
          for (const message of messages) {
            const dedupeKey = message.envelope?.messageId || `${message.mailbox}:${message.uid}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);
            results.push(message);
          }
        }
      }

      results.sort((left, right) => {
        const leftDate = left.envelope?.date ? new Date(left.envelope.date).getTime() : 0;
        const rightDate = right.envelope?.date ? new Date(right.envelope.date).getTime() : 0;
        return rightDate - leftDate;
      });

      return results.slice(0, limit);
    } finally {
      await this.disconnect();
    }
  }

  /**
   * Lightweight search for listings: fetch envelope + bodyStructure (+ only the
   * first text part for a preview) instead of the full RFC822 source. A real
   * inbox message can be MULTIPLE MEGABYTES of inline images/attachments; the
   * previous path downloaded all of it just to keep envelope fields + a 240-char
   * preview, which timed out the tool on heavy threads. envelope/bodyStructure are
   * tiny, and the text body is tens of KB at most.
   */
  async searchSummaries(query: string, mailboxes: string[] = [], limit = 50, counts?: MailboxSearchCount[]): Promise<MailSearchSummary[]> {
    await this.connect();
    try {
      const results: MailSearchSummary[] = [];
      const seen = new Set<string>();
      // A query can split into several IMAP searches; a message two of them match counts once.
      const matched = new Map<string, { uids: Set<number>; exists: number | null }>();
      for (const { mailbox, imapQueries } of this.searchesFor(query, mailboxes)) {
        for (const imapQuery of imapQueries) {
          const onMatched = (uids: number[], exists: number | null): void => {
            const entry = matched.get(mailbox) ?? { uids: new Set<number>(), exists: null };
            for (const uid of uids) entry.uids.add(uid);
            entry.exists = exists ?? entry.exists;
            matched.set(mailbox, entry);
          };
          for (const summary of await this.fetchSummariesFromMailbox(mailbox, imapQuery, limit, onMatched)) {
            const dedupeKey = summary.messageId || `${summary.mailbox}:${summary.uid}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);
            results.push(summary);
          }
        }
      }
      results.sort((left, right) => new Date(right.date).getTime() - new Date(left.date).getTime());
      for (const [mailbox, entry] of matched) {
        counts?.push({ accountId: this.account.id, mailbox, matched: entry.uids.size, exists: entry.exists });
      }
      return results.slice(0, limit);
    } finally {
      await this.disconnect();
    }
  }

  /**
   * The uids a search matched. The library answers `false` when the server refuses the search, and throws when
   * no answer came or it could not be read. Read as "nothing matched", that told the user they had no unread mail.
   */
  private async searchUids(mailbox: string, imapQuery: Record<string, unknown>): Promise<number[]> {
    const uids = await this.outcome(this.client!.search(imapQuery, { uid: true }));
    if (Array.isArray(uids)) return uids;
    const searched = `${mailbox} of ${this.account.id}`;
    throw new Error(this.refused
      ? `The mail server refused to search ${searched}, so it is not known which messages match.`
      : `${this.noAnswer()} while ${searched} was being searched, so it is not known which messages match. Try again.`);
  }

  /**
   * The messages with these uids. Once the server has said goodbye or the connection is closed, the library
   * sends no FETCH. It throws then, or ends as if there were no such message: a search that had matched 30
   * was answered as one that had matched none.
   */
  private async *fetchMessages(uids: string | number[], query: FetchQueryObject): AsyncGenerator<FetchMessageObject> {
    let none = true;
    // The library's types do not name the two properties.
    const lost = (): boolean => {
      const { state, states } = this.client as ImapFlow & { state?: number; states?: { SELECTED?: number } };
      return none && state !== states?.SELECTED;
    };
    try {
      for await (const message of this.client!.fetch(uids, query, { uid: true })) {
        none = false;
        yield message;
      }
    } catch (err) {
      if (!lost()) throw err;
    }
    if (lost()) throw new Error("The connection to the mail server was lost before the messages could be read. Try again.");
  }

  /**
   * Pick the `limit` genuinely newest UIDs.
   *
   * Tail-slicing the UID list assumes UID order == date order, which is only true
   * while messages arrive and are never moved: a bulk move assigns NEW (high) UIDs
   * to OLD messages, so in Archive/All-Mail the tail can be the oldest mail in the
   * box. Measured on a real 544-message Strato INBOX, UID order already did NOT
   * match date order.
   *
   * So when the result set is larger than the limit we do an envelope-only pre-pass
   * and sort by the actual date. Envelopes are cheap — ~0.24 ms/message measured
   * (544 messages in 132 ms), versus the full-source fetch this is selecting for.
   * Above PREPASS_MAX_UIDS the pre-pass itself would start to matter against the
   * 20 s tool timeout, so we keep the old heuristic there and say so in the log.
   */
  private async selectNewestUids(uids: number[], limit: number): Promise<number[]> {
    if (uids.length <= limit) return uids;
    if (uids.length > PREPASS_MAX_UIDS) {
      log.warn(
        { candidates: uids.length, limit, cap: PREPASS_MAX_UIDS },
        "result set too large for a date-ordered pre-pass — falling back to UID order, which is wrong for mailboxes that received bulk moves",
      );
      return uids.slice(-limit);
    }

    const dated: Array<{ uid: number; time: number }> = [];
    for await (const message of this.fetchMessages(uids, { uid: true, envelope: true })) {
      const raw = (message.envelope as { date?: unknown } | undefined)?.date;
      const time = raw ? new Date(raw as string).getTime() : Number.NaN;
      // A missing/unparsable Date header sorts oldest rather than winning the
      // window on a NaN comparison.
      dated.push({ uid: message.uid, time: Number.isFinite(time) ? time : 0 });
    }
    if (dated.length === 0) return uids.slice(-limit);

    dated.sort((a, b) => a.time - b.time);
    // Back to ascending UID order: callers and IMAP FETCH both expect that.
    return dated.slice(-limit).map((d) => d.uid).sort((a, b) => a - b);
  }

  private async fetchSummariesFromMailbox(
    mailbox: string,
    imapQuery: Record<string, unknown>,
    limit = 50,
    onMatched?: (uids: number[], exists: number | null) => void,
  ): Promise<MailSearchSummary[]> {
    const lock = await this.client!.getMailboxLock(mailbox);
    try {
      const uids = await this.searchUids(mailbox, imapQuery);
      const exists = this.client!.mailbox ? this.client!.mailbox.exists : undefined;
      assertSearchConsistent(mailbox, imapQuery, uids.length, exists);
      onMatched?.(uids, typeof exists === "number" ? exists : null);
      if (uids.length === 0) return [];
      const recentUids = await this.selectNewestUids(uids, limit);

      // Pass 1 — envelope + bodyStructure only (no source): from/to/cc/subject/date,
      // attachment count, and which part holds the text body.
      interface Meta { uid: number; envelope: Record<string, unknown> | undefined; attachmentCount: number; textPart?: string; textEncoding?: string; textCharset?: string; textIsHtml: boolean }
      const metas: Meta[] = [];
      for await (const message of this.fetchMessages(recentUids, { uid: true, envelope: true, bodyStructure: true })) {
        const leaf = firstTextLeaf(message.bodyStructure as unknown as BodyNode);
        metas.push({
          uid: message.uid,
          envelope: message.envelope as unknown as Record<string, unknown> | undefined,
          attachmentCount: countAttachmentLeaves(message.bodyStructure as unknown as BodyNode),
          // The library gives a mail that is one text and nothing else no number for it, and no such mail had a preview.
          textPart: leaf ? leaf.part ?? "1" : undefined,
          textEncoding: leaf?.encoding,
          textCharset: leaf?.parameters?.["charset"] ?? undefined,
          textIsHtml: (leaf?.type ?? "").toLowerCase() === "text/html",
        });
      }

      // Pass 2 — fetch ONLY the (small) text parts for previews, in one batched
      // fetch over the union of distinct part ids. Skips every attachment.
      const distinctParts = [...new Set(metas.map((m) => m.textPart).filter((p): p is string => Boolean(p)))];
      const previewByUid = new Map<number, string>();
      if (distinctParts.length > 0) {
        const bodyParts = distinctParts.map((key) => ({ key, start: 0, maxLength: PREVIEW_BYTES }));
        for await (const message of this.fetchMessages(recentUids, { uid: true, bodyParts })) {
          const meta = metas.find((m) => m.uid === message.uid);
          if (!meta?.textPart) continue;
          const buf = message.bodyParts?.get(meta.textPart);
          if (buf) previewByUid.set(message.uid, previewText(decodeBodyPart(buf, meta.textEncoding, meta.textCharset), meta.textIsHtml));
        }
      }

      return metas.map((meta): MailSearchSummary => {
        const env = (meta.envelope ?? {}) as { subject?: string | null; date?: unknown; messageId?: string | null; from?: EnvelopeAddress[] | null; to?: EnvelopeAddress[] | null; cc?: EnvelopeAddress[] | null };
        const date = env.date ? new Date(env.date as string) : new Date();
        return {
          accountId: this.account.id,
          mailbox,
          uid: meta.uid,
          messageId: env.messageId ?? "",
          from: listed(formatEnvelopeAddresses(env.from)) || "Unknown",
          to: listed(formatEnvelopeAddresses(env.to)) || "Unknown",
          cc: listed(formatEnvelopeAddresses(env.cc)),
          subject: listed(env.subject ?? "(No Subject)"),
          date: Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString(),
          attachmentCount: meta.attachmentCount,
          textPreview: previewByUid.get(meta.uid) ?? "",
        };
      });
    } finally {
      lock.release();
    }
  }

  async readMessage(mailbox: string, uid: number): Promise<RawMailMessage | null> {
    await this.connect();
    try {
      const lock = await this.client!.getMailboxLock(mailbox);
      try {
        for await (const message of this.fetchMessages(String(uid), { uid: true, envelope: true, source: true })) {
          return {
            accountId: this.account.id,
            mailbox,
            uid: message.uid,
            envelope: message.envelope
              ? {
                  subject: message.envelope.subject ?? undefined,
                  date: message.envelope.date instanceof Date ? message.envelope.date : undefined,
                  messageId: message.envelope.messageId ?? undefined,
                  from: message.envelope.from?.map((entry) => ({ name: entry.name ?? undefined, address: entry.address ?? undefined })),
                  to: message.envelope.to?.map((entry) => ({ name: entry.name ?? undefined, address: entry.address ?? undefined })),
                }
              : undefined,
            source: message.source as Buffer,
          };
        }
        return null;
      } finally {
        lock.release();
      }
    } finally {
      await this.disconnect();
    }
  }

  /**
   * The folder at this path, made when there is none. One of the same name somewhere else is not it, or no
   * "Projects" could be made beside "Archive/Projects". But "Trash" is the one the server marks as the trash.
   */
  async createMailbox(wanted: string): Promise<MailboxInfo> {
    await this.connect();
    try {
      // For "Projects/", with the separator behind it, some servers make a mere parent of other folders. No mail
      // goes into that, so a move that was to make its folder failed, however often it was tried.
      const { delimiter } = this.namespace;
      let path = wanted;
      while (delimiter && path.endsWith(delimiter) && path !== delimiter) path = path.slice(0, -delimiter.length);
      const marked = this.ownMailboxes().filter((entry) => entry.specialUseSource === "extension");
      const existing = this.matchMailboxes(path, marked)[0];
      if (existing) {
        return {
          path: existing.path,
          name: existing.name,
          specialUse: existing.specialUse ?? null,
          delimiter: existing.delimiter,
        };
      }

      const created = await this.client!.mailboxCreate(path);
      this.mailboxList = await this.client!.list();
      const mailbox = this.matchMailboxes(created.path)[0] ?? this.matchMailboxes(path)[0];
      return {
        path: mailbox?.path ?? created.path,
        name: mailbox?.name ?? created.path.split(mailbox?.delimiter ?? "/").pop() ?? created.path,
        specialUse: mailbox?.specialUse ?? null,
        delimiter: mailbox?.delimiter ?? "/",
      };
    } finally {
      await this.disconnect();
    }
  }

  /**
   * Files a sent mail into the account's Sent folder, marked read. Null when the account has no
   * Sent folder: none is made up, the caller reports the copy as not filed.
   */
  async appendToSent(message: Buffer): Promise<{ mailbox: string } | null> {
    await this.connect();
    try {
      const mailbox = this.findMailboxByRole("sent");
      if (!mailbox) return null;
      await this.client!.append(mailbox, message, ["\\Seen"]);
      return { mailbox };
    } finally {
      await this.disconnect();
    }
  }

  async deleteMailbox(path: string): Promise<MailboxDeleteResult> {
    await this.connect();
    try {
      const deleted = await this.client!.mailboxDelete(path);
      return {
        deleted: true,
        path: deleted.path,
      };
    } finally {
      await this.disconnect();
    }
  }

  /** Null when the folder holds no such mail: it was moved or deleted before, or it is in another one. */
  async moveMessage(mailbox: string, uid: number, destinationMailbox: string): Promise<MoveResult | null> {
    return this.inTurn(mailbox, uid, async () => {
      const destination = await this.findDestination(destinationMailbox, `${mailbox}#${uid}`);
      const lock = await this.client!.getMailboxLock(mailbox);
      try {
        if (!(await this.holds(uid))) return null;
        return { destination: await this.moveSelected(mailbox, uid, destination) };
      } finally {
        lock.release();
      }
    });
  }

  /** Null like moveMessage. */
  async deleteMessage(mailbox: string, uid: number, permanent = false): Promise<DeleteResult | null> {
    return this.inTurn(mailbox, uid, async () => {
      const lock = await this.client!.getMailboxLock(mailbox);
      try {
        if (!(await this.holds(uid))) return null;
        const trashMailbox = permanent ? null : this.findTrash(`${mailbox}#${uid}`);
        // "Trash" can be short for "INBOX.Trash". Taken for another folder than the trash, its mails were not
        // deleted, only moved from the trash into the trash.
        const selected = this.client!.mailbox ? this.client!.mailbox.path : mailbox;
        if (trashMailbox && trashMailbox !== selected) {
          return {
            deleted: true,
            movedToTrash: true,
            destination: await this.moveSelected(mailbox, uid, trashMailbox),
          };
        }

        const deleted = await this.expungeSelected(uid);
        if (deleted) return { deleted: true, movedToTrash: false };
        const message = `${mailbox}#${uid} of ${this.account.id}`;
        throw new Error(deleted === false
          ? `The mail server refused to delete message ${message}: it is still there, perhaps marked as deleted.`
          : `${this.noAnswer()} while message ${message} was being deleted: it may or may not be gone. Look in ${mailbox} before trying again.`);
      } finally {
        lock.release();
      }
    });
  }

  /**
   * Connects for a move or a delete, once an earlier one of the same mail has ended. A caller that gave up on a
   * batch gives it again while the service is still at it: both then found the mail there, and on a server
   * without MOVE both copied it.
   */
  private async inTurn<T>(mailbox: string, uid: number, work: () => Promise<T>): Promise<T> {
    const mail = JSON.stringify([this.account.id, mailbox, uid]);
    const earlier = inWork.get(mail);
    const mine = (async () => {
      if (earlier) await Promise.race([earlier.catch(() => undefined), pause(LONGEST_WAIT_MS, undefined, { ref: false })]);
      await this.connect();
      try {
        return await work();
      } finally {
        await this.disconnect();
      }
    })();
    inWork.set(mail, mine);
    try {
      return await mine;
    } finally {
      if (inWork.get(mail) === mine) inWork.delete(mail);
    }
  }

  /**
   * Whether the selected folder holds this mail. Asked before it is moved or deleted: the server skips a uid
   * it does not have and answers OK, and that was reported as done.
   */
  private async holds(uid: number): Promise<boolean> {
    let there = false;
    for await (const message of this.fetchMessages(String(uid), { uid: true })) there ||= message.uid === uid;
    return there;
  }

  /**
   * The folder a deleted mail goes to, null for an account without one, whose mails are deleted for good.
   * Refused when the only trash in sight is somebody else's: the mail would lie open to them there, and the
   * account may have one of its own under a name nobody here knows.
   */
  private findTrash(message: string): string | null {
    const own = this.findMailboxByRole("trash");
    const theirs = this.foldersOfMail().find((entry) => entry.specialUse === "\\Trash");
    if (own || !theirs) return own;
    throw new HTTPException(409, {
      message: `Message ${message} was not deleted: no trash folder of the account ${this.account.id} itself was found, only ${theirs.path}, which others can read. Move the message to the account's own trash folder, or delete it for good.`,
    });
  }

  /**
   * Moves one mail out of the selected folder and answers where it went.
   *
   * The library answers a move the server refused, and one the connection was lost in, with `false`.
   * Where the server has no MOVE it copies the mail and deletes it whatever became of the copy: a mail
   * whose copy was refused was gone for good. So those two steps are taken here, the second one only
   * once the server has confirmed the first.
   */
  private async moveSelected(mailbox: string, uid: number, destination: string): Promise<string> {
    const client = this.client!;
    const message = `${mailbox}#${uid} of ${this.account.id}`;
    if (client.capabilities.has("MOVE")) {
      const moved = await this.outcome(client.messageMove([uid], destination, { uid: true }));
      if (moved) return moved.destination;
      throw new Error(moved === false
        ? `The mail server refused to move message ${message} to ${destination}: it is still in ${mailbox}.`
        : `${this.noAnswer()} while message ${message} was being moved to ${destination}: it may or may not have been moved. Look in both mailboxes before trying again.`);
    }

    const copied = await this.outcome(client.messageCopy([uid], destination, { uid: true }));
    if (!copied) {
      throw new Error(copied === false
        ? `The mail server refused to copy message ${message} to ${destination}, so it was not moved: it is still in ${mailbox}.`
        : `${this.noAnswer()} while message ${message} was being copied to ${destination}: it is still in ${mailbox}, and a copy may be in ${destination}. Look there before trying again.`);
    }
    const deleted = await this.expungeSelected(uid);
    if (deleted) return copied.destination;
    throw new Error(deleted === false
      ? `Message ${message} was copied to ${destination}, but the mail server refused to delete it from ${mailbox}: it is now in both. Do not move it again.`
      : `Message ${message} was copied to ${destination}. ${this.noAnswer()} while it was being deleted from ${mailbox}: it may be in both. Do not move it again; look in ${mailbox} and delete it there if it is still listed.`);
  }

  /**
   * Deletes one mail of the selected folder for good, and answers like `outcome`. The mark is set on its own
   * first: the library does not look at whether the server took it, and the EXPUNGE after a refused one is
   * answered with OK and removes nothing.
   */
  private async expungeSelected(uid: number): Promise<boolean | undefined> {
    const client = this.client!;
    if (!(await this.outcome(client.messageFlagsAdd([uid], ["\\Deleted"], { uid: true })))) {
      // No EXPUNGE was sent. As long as the connection stands, the mail is known to be still there.
      return client.usable ? false : undefined;
    }
    const expunged = await this.outcome(client.messageDelete([uid], { uid: true }));
    if (!expunged) return expunged;
    // Where the rights forbid a deletion, Dovecot answers both commands with OK and keeps the mail.
    return this.holds(uid).then((there) => !there, () => undefined);
  }

  /**
   * What became of a command: its result, `false` when the server refused it, undefined when nobody knows.
   * The library answers some failures with `false` too and throws at others. Nobody knows when the connection
   * was lost, nor when the answer could not be read: the server may have done the work.
   */
  private async outcome<T>(command: Promise<T | false>): Promise<T | false | undefined> {
    this.refused = false;
    const result = await command.catch((err: unknown) => {
      log.warn({ err, accountId: this.account.id }, "IMAP command failed");
      return undefined;
    });
    return result || (this.refused ? false : undefined);
  }

  /** Why nobody knows what became of a command, as the sentence about it begins. */
  private noAnswer(): string {
    return this.client!.usable ? "The mail server gave no readable answer" : "The connection to the mail server was lost";
  }

  private async connect(): Promise<void> {
    // On a connection kept from the mail before: the server's answer says which mails another connection has moved
    // out of the folder since, which would still seem to be there. And if the server has hung up in the meantime,
    // that shows here, before anything is done.
    if (this.kept && this.client?.usable) await this.client.noop().catch(() => undefined);
    if (this.client?.usable) return;
    await this.disconnect();
    this.client = new ImapFlow({
      host: this.account.imap.host,
      port: this.account.imap.port,
      secure: this.account.imap.secure,
      auth: {
        user: this.account.imap.user,
        pass: this.account.imap.pass,
      },
      logger: false,
      // imapflow switches on every extension a server offers (CONDSTORE, IMAP4rev2). With IMAP4rev2
      // on, Strato answers SEARCH ALL on a 570-message INBOX with an empty ESEARCH — no message
      // matched any search, and the agent told the user the mailbox was empty (2026-10-17). Nothing
      // here uses either extension.
      disableAutoEnable: true,
    });
    // imapflow reports a lost connection as an event, and unheard it ends the service. SEARCH, MOVE, COPY,
    // STORE and EXPUNGE do not fail when it is lost in them: they answer `false`, as they do when the server
    // refuses them, so whoever sends one looks at its answer.
    this.client.on("error", (err) => log.warn({ err, accountId: this.account.id }, "IMAP connection lost"));
    this.client.on("response", ({ response }) => { this.refused = /^(?:NO|BAD)$/i.test(response); });
    this.hangUpAfterGoodbye(this.client);
    try {
      await this.client.connect();
      this.mailboxList = await this.client.list();
    } catch (err) {
      await this.disconnect();
      throw err;
    }
  }

  /**
   * Closes the connection once the server has said goodbye. The server should do that, and some leave the line
   * open: the library then waited five minutes for the answer to its last command.
   */
  private hangUpAfterGoodbye(client: ImapFlow): void {
    // The library's types do not name the two properties.
    const { states } = client as ImapFlow & { states?: { LOGOUT?: number } };
    let saidGoodbye = false;
    this.farewell = setInterval(() => {
      if (states?.LOGOUT === undefined || (client as ImapFlow & { state?: number }).state !== states.LOGOUT) return;
      // Not at once: the answer can be on its way.
      if (saidGoodbye) client.close();
      saidGoodbye = true;
    }, 1_000).unref();
  }

  private async disconnect(): Promise<void> {
    const client = this.client;
    if (!client || (this.kept && client.usable)) return;
    this.client = null;
    this.mailboxList = [];
    clearInterval(this.farewell);
    await Promise.race([client.logout().catch(() => undefined), pause(GOODBYE_MS, undefined, { ref: false })]);
    // After a goodbye of the server's own the library leaves this to it.
    client.close();
  }

  /**
   * What a query searches for in which folder: in those listed, or the inbox when there are none, and in those
   * the query names. A name counts for the alternative it stands in. Taken for all of "from:ben OR (in:sent
   * to:ben)", it left the inbox out, and what Ben had written was missing without a word.
   */
  private searchesFor(query: string, listed: string[]): Array<{ mailbox: string; imapQueries: Array<Record<string, unknown>> }> {
    const whole = GmailQueryParser.parse(query);
    const mailboxes = new Set([...(listed.length > 0 ? listed : ["INBOX"]), ...this.resolveMailboxHints(whole.mailboxHints)]);
    const pathOf = (name: string): string | undefined => this.resolveMailboxHints([name])[0];
    return [...mailboxes].map((mailbox) => {
      // Each of these is opened by its path. Read as a name, "Trash" can be another folder, the one the server
      // marks as the trash: "in:Trash/" was then asked of no folder at all.
      const here = this.matchMailboxes(mailbox)[0]?.path ?? mailbox;
      const { imapQueries } = GmailQueryParser.parse(query, (name) => pathOf(name) === here);
      // A query about other folders alone asks nothing of this one. When it is listed, it is searched all the same.
      return { mailbox, imapQueries: imapQueries.length === 0 && listed.includes(mailbox) ? whole.imapQueries : imapQueries };
    });
  }

  /** The folders a search names (in:sent, in:Projects), each by its role or as a move would find it. */
  private resolveMailboxHints(hints: string[]): string[] {
    return hints
      .map((hint) => this.findMailboxByRole(hint)
        // To look into a folder of others shows nobody anything, so its name alone will do.
        ?? [this.ownMailboxes(), this.foldersOfMail()].flatMap((byName) => this.matchMailboxes(hint, byName))[0]?.path
        ?? hint)
      .filter((value, index, array) => array.indexOf(value) === index);
  }

  /** The folders that hold mail. A server also lists those that are there only as the parent of others. */
  private foldersOfMail(): MailboxEntry[] {
    return this.mailboxList.filter((entry) => ![...entry.flags].some((flag) => flag.toLowerCase() === "\\noselect"));
  }

  /**
   * The account's own folders. A server lists beside them those that other people share and the public ones,
   * and what is put into one of these others can read. A folder belongs to the tree whose prefix fits it
   * longest; INBOX is always the account's own.
   */
  private ownMailboxes(): MailboxEntry[] {
    // The library's types do not name the property.
    const { personal, other, shared } = (this.client as (ImapFlow & { namespaces?: Namespaces }) | null)?.namespaces ?? {};
    const fit = (entry: MailboxEntry, ...trees: Array<Namespaces["other"]>): number =>
      Math.max(-1, ...trees.flatMap((tree) => tree || []).filter(({ prefix }) => entry.pathAsListed.startsWith(prefix)).map(({ prefix }) => prefix.length));
    return this.foldersOfMail().filter((entry) => entry.path === "INBOX" || fit(entry, personal) >= fit(entry, other, shared));
  }

  /** What the paths of the account's own folders begin with, and what separates their parts. */
  private get namespace(): { prefix?: string; delimiter?: string | null } {
    // The library's types do not name the property.
    return (this.client as (ImapFlow & { namespace?: { prefix?: string; delimiter?: string | null } }) | null)?.namespace ?? {};
  }

  /**
   * The listed folders a path can mean, by the closest match there is: the path itself, the path below the
   * prefix, either in another case, one of the folders `byName` that bears it as its name. The path goes
   * first, or a mail for "Projects" would land in "Archive/Projects", which is listed before it.
   */
  private matchMailboxes(path: string, byName: readonly MailboxEntry[] = []): MailboxEntry[] {
    // On some servers every folder lies below a prefix ("INBOX."), which the library puts before a path
    // that lacks it.
    const { prefix = "", delimiter } = this.namespace;
    // INBOX is one folder in any case (RFC 3501), and another one than "INBOX.INBOX" below the prefix.
    const paths = [path.toUpperCase() === "INBOX" ? "INBOX" : path, `${prefix}${path}`];
    const inAnyCase = paths.map((one) => one.toLowerCase());
    const folders = this.foldersOfMail();
    const closest = [
      folders.filter((entry) => entry.path === paths[0]),
      folders.filter((entry) => entry.path === paths[1]),
      folders.filter((entry) => inAnyCase.includes(entry.path.toLowerCase())),
      byName.filter((entry) => entry.name.toLowerCase() === inAnyCase[0]),
    ];
    const found = closest.find((entries) => entries.length > 0);
    if (found) return found;
    // "Invoices/" is the folder "Invoices", also when it is made under that name: the separator behind it
    // only announces folders below it.
    return delimiter && path.endsWith(delimiter) ? this.matchMailboxes(path.slice(0, -delimiter.length), byName) : [];
  }

  /**
   * The path of the folder a message is to be moved to. Looked up before the move is sent: the server
   * refuses a folder it does not have, and that was reported like a move that worked. A folder of others is
   * meant only by its whole path: a private mail for "Invoices" would lie open in the one a colleague shares.
   */
  private async findDestination(wanted: string, message: string): Promise<string> {
    const paths = (found: MailboxEntry[]): string => found.map((entry) => entry.path).join(", ");
    const found = this.matchMailboxes(wanted, this.ownMailboxes());
    if (found.length === 1) return found[0]!.path;
    if (found.length > 1) throw new HTTPException(404, {
      message: `The account ${this.account.id} has several mailboxes named ${wanted}, so message ${message} was not moved. Name the one you mean by its whole path: ${paths(found)}.`,
    });
    // A server may take a path that it does not list, such as those from before a move to another server.
    const unlisted = await this.client!.status(wanted, { uidValidity: true }).catch(() => undefined);
    if (unlisted && unlisted.uidValidity !== undefined) return unlisted.path;
    if (!this.client!.usable) throw new Error(`${this.noAnswer()} before message ${message} of ${this.account.id} was moved: it is still where it was. Try again.`);
    const theirs = this.matchMailboxes(wanted, this.foldersOfMail());
    throw new HTTPException(404, {
      message: `The account ${this.account.id} has no mailbox ${wanted}${theirs.length > 0 ? " of its own" : ""}, so message ${message} was not moved. Name one it has, or set createDestination to have it made.${
        theirs.length > 0 ? ` Others can read what is in ${paths(theirs)}: name it by its whole path only when the message is meant for them too.` : ""}`,
    });
  }

  private findMailboxByRole(role: string): string | null {
    const specialUseMap: Record<string, string> = {
      sent: "\\Sent",
      drafts: "\\Drafts",
      trash: "\\Trash",
      junk: "\\Junk",
      archive: "\\Archive",
      all: "\\All",
    };
    const own = this.ownMailboxes();
    const specialUse = specialUseMap[role.toLowerCase()];
    if (specialUse) {
      // The library gives each role to one folder of the whole list. When that is somebody else's, the
      // account's own one still bears the mark the server gave it.
      const mailbox = own.find((entry) => entry.specialUse === specialUse) ?? own.find((entry) => entry.flags.has(specialUse));
      if (mailbox) return mailbox.path;
    }

    const variants: Record<string, string[]> = {
      sent: ["sent", "sent items", "sent messages", "sent mail", "gesendet", "gesendete objekte", "gesendete elemente"],
      drafts: ["drafts", "draft", "entwürfe"],
      trash: ["trash", "deleted", "deleted items", "papierkorb", "gelöschte objekte", "gelöschte elemente"],
      junk: ["junk", "spam", "junk-e-mail"],
      archive: ["archive", "archiv"],
      inbox: ["inbox"],
    };
    const candidates = variants[role.toLowerCase()] ?? [];
    for (const candidate of candidates) {
      const mailbox = own.find((entry) => entry.name.toLowerCase() === candidate || entry.path.toLowerCase() === candidate);
      if (mailbox) return mailbox.path;
    }
    return null;
  }

  private async fetchFromMailbox(mailbox: string, imapQuery: Record<string, unknown>, limit = 50): Promise<RawMailMessage[]> {
    const lock = await this.client!.getMailboxLock(mailbox);
    try {
      const uids = await this.searchUids(mailbox, imapQuery);
      if (uids.length === 0) return [];
      // Only fetch the most recent `limit` messages. Without this cap a broad
      // query (e.g. an empty "ALL" search) fetched the FULL raw source of EVERY
      // message in the mailbox, hanging past the 20s tool timeout on a real inbox
      // (session d251793b: mail_search aborted twice while mail_list_unread —
      // which matches few messages — stayed fast). Which messages are "newest" is
      // decided by date, not UID tail — see selectNewestUids.
      const recentUids = await this.selectNewestUids(uids, limit);
      const messages: RawMailMessage[] = [];
      for await (const message of this.fetchMessages(recentUids, { uid: true, envelope: true, source: true })) {
        messages.push({
          accountId: this.account.id,
          mailbox,
          uid: message.uid,
          envelope: message.envelope
            ? {
                subject: message.envelope.subject ?? undefined,
                date: message.envelope.date instanceof Date ? message.envelope.date : undefined,
                messageId: message.envelope.messageId ?? undefined,
                from: message.envelope.from?.map((entry) => ({ name: entry.name ?? undefined, address: entry.address ?? undefined })),
                to: message.envelope.to?.map((entry) => ({ name: entry.name ?? undefined, address: entry.address ?? undefined })),
              }
            : undefined,
          source: message.source as Buffer,
        });
      }
      return messages;
    } finally {
      lock.release();
    }
  }
}