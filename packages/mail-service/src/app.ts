import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { EmailParser } from "./email-parser.js";
import { MailAccountClient, type MailboxSearchCount } from "./imap-client.js";
import { log } from "./logger.js";
import { sendDraft } from "./smtp-client.js";
import type { DraftAttachment, DraftRecord, MailAccountConfig, MailSummary, MessageRef } from "./types.js";
import { DraftStore } from "./draft-store.js";
import { GmailQueryParser } from "./query-parser.js";
import { calendarRoutes } from "./calendar-routes.js";
import { contactsRoutes } from "./contacts-routes.js";
import { accountAllowsUser, getAccount, mailCaller, type MailCaller } from "./account-access.js";

const SearchRequestSchema = z.object({
  accountIds: z.array(z.string()).optional(),
  mailboxes: z.array(z.string()).optional(),
  query: z.string().default(""),
  limit: z.number().int().min(1).max(200).default(50),
  /** Answer `{ messages, counts }` instead of the bare list: how many each mailbox matched and holds. */
  withCounts: z.boolean().default(false),
});

const ReadRequestSchema = z.object({
  accountId: z.string().min(1),
  mailbox: z.string().min(1),
  uid: z.number().int().positive(),
});

const AttachmentRequestSchema = ReadRequestSchema.extend({
  /** 1-based, as /api/messages/read lists the attachments. */
  index: z.number().int().positive(),
});

/** Largest attachment handed out; the body carries it base64-encoded, a third larger again. */
const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

const MailboxCreateSchema = z.object({
  accountId: z.string().min(1),
  path: z.string().min(1),
});

const MailboxDeleteSchema = z.object({
  accountId: z.string().min(1),
  path: z.string().min(1),
});

const MessageActionItemSchema = z.object({
  accountId: z.string().min(1),
  mailbox: z.string().min(1),
  uid: z.number().int().positive(),
});

const MessageMoveSchema = z.object({
  items: z.array(MessageActionItemSchema).min(1),
  destinationMailbox: z.string().min(1),
  createDestination: z.boolean().default(false),
});

const MessageDeleteSchema = z.object({
  items: z.array(MessageActionItemSchema).min(1),
  permanent: z.boolean().default(false),
});

/** Most files one draft carries, and their size together: mail servers take about 25 MB a message, and base64 makes a file a third larger. */
export const DRAFT_ATTACHMENTS_MAX = 10;
export const DRAFT_ATTACHMENTS_MAX_BYTES = 15 * 1024 * 1024;

const DraftCreateSchema = z.object({
  accountId: z.string().min(1),
  to: z.array(z.string().email()).min(1),
  cc: z.array(z.string().email()).default([]),
  bcc: z.array(z.string().email()).default([]),
  subject: z.string().min(1),
  textBody: z.string().min(1),
  htmlBody: z.string().optional(),
  replyTo: z.object({
    accountId: z.string().min(1),
    mailbox: z.string().min(1),
    uid: z.number().int().positive(),
  }).optional(),
  attachments: z.array(z.object({
    // A name, not a path, and nothing that could end a MIME header line.
    filename: z.string().min(1).max(255).refine(
      (name) => !/[\\/]/.test(name) && ![...name].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f),
      "a file name, not a path",
    ),
    contentType: z.string().max(255).regex(/^[\w.+-]+\/[\w.+-]+(?:; ?[\w.+-]+=[\w.+-]+)*$/, "a MIME type"),
    contentBase64: z.string().min(1).regex(/^[A-Za-z0-9+/]+={0,2}$/, "base64"),
  })).max(DRAFT_ATTACHMENTS_MAX).optional(),
});

// A PATCH names only what it changes. cc and bcc lose their default here: zod 4 runs a default inside
// .partial(), and draft-store spreads the patch over the draft, so [] would empty both lists.
const DraftUpdateSchema = DraftCreateSchema.extend({
  cc: z.array(z.string().email()),
  bcc: z.array(z.string().email()),
}).partial().omit({ accountId: true });

/** The files as a draft keeps them, each sized; a 413 when together they are more than one mail carries. */
function draftAttachments(input: ReadonlyArray<{ filename: string; contentType: string; contentBase64: string }>): DraftAttachment[] {
  const attachments = input.map((attachment) => ({ ...attachment, size: Buffer.byteLength(attachment.contentBase64, "base64") }));
  const total = attachments.reduce((sum, attachment) => sum + attachment.size, 0);
  if (total > DRAFT_ATTACHMENTS_MAX_BYTES) {
    const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    throw new HTTPException(413, { message: `The attachments come to ${mb(total)}; a draft carries at most ${mb(DRAFT_ATTACHMENTS_MAX_BYTES)}.` });
  }
  return attachments;
}

/** Where the account's copy of a sent mail went, or why it went nowhere. */
type SentCopy = { saved: true; mailbox: string } | { saved: false; reason: string };

/**
 * Files the copy of a sent mail into the account's Sent folder. Never throws: the mail is out
 * either way, and a send answered as failed would be sent again.
 */
async function fileSentCopy(account: MailAccountConfig, copy: Buffer): Promise<SentCopy> {
  if (account.smtp.saveToSent === false) return { saved: false, reason: "the account's provider files sent mail itself (smtp.saveToSent is off)" };
  try {
    const filed = await new MailAccountClient(account).appendToSent(copy);
    return filed ? { saved: true, mailbox: filed.mailbox } : { saved: false, reason: "the account has no Sent folder" };
  } catch (err) {
    log.warn({ err, accountId: account.id }, "a sent mail was not filed into the Sent folder");
    return { saved: false, reason: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
  }
}

/** A draft as the API answers it: its files by name, type and size, never their content. */
function publicDraft(draft: DraftRecord): DraftRecord {
  if (!draft.attachments) return draft;
  return { ...draft, attachments: draft.attachments.map(({ contentBase64: _content, ...kept }) => kept) };
}

/**
 * The In-Reply-To and References of a reply to `ref`, read from that message, so the recipient's
 * client files the reply under it. A 404 when the message is not there: a draft that names a
 * message to answer and cannot find it is a wrong reference, not a new mail.
 */
async function replyThread(accounts: MailAccountConfig[], ref: MessageRef, caller: MailCaller): Promise<Pick<DraftRecord, "inReplyTo" | "references">> {
  const account = getAccount(accounts, ref.accountId, caller);
  const message = await new MailAccountClient(account).readMessage(ref.mailbox, ref.uid);
  if (!message) throw new HTTPException(404, { message: `Message ${ref.mailbox}#${ref.uid} was not found: there is nothing to reply to.` });
  const parsed = await EmailParser.parse(message);
  const messageId = parsed.messageId.trim();
  if (!messageId) return {};
  return { inReplyTo: messageId, references: [...parsed.references.filter((id) => id !== messageId), messageId] };
}

/** Why something failed. A command the mail server refused is only "Command failed" as an error: its own words stand beside that. */
function reason(err: unknown): string {
  const { responseText, message } = (err ?? {}) as { responseText?: string; message?: string };
  return responseText || message || String(err);
}

/** The error with more said behind it, or as it is when there is nothing to say. */
function withMore(err: unknown, said: readonly string[]): unknown {
  if (said.length === 0) return err;
  const failure = reason(err).replace(/\.?$/, ".");
  return new HTTPException(err instanceof HTTPException ? err.status : 500, { message: [failure, ...said].join(" "), cause: err });
}

/** A move or a delete of several messages, and what has become of them so far. */
class Batch {
  /** The messages by account, each once: named twice, it would be missing the second time. */
  readonly accounts: Array<{ account: MailAccountConfig; items: MessageRef[] }> = [];
  /** The messages done, each with where it went. */
  readonly results: Array<MessageRef & Record<string, unknown>> = [];
  /** The messages that were not where the caller had seen them. */
  readonly missing: MessageRef[] = [];
  private readonly total: number;

  /** Authorizes every account before a message of any is touched, or a batch would stop at a foreign one half done. */
  constructor(private readonly verb: "moved" | "deleted", items: readonly MessageRef[], accounts: MailAccountConfig[], caller: MailCaller) {
    const byAccount = new Map<string, { account: MailAccountConfig; items: Map<string, MessageRef> }>();
    for (const item of items) {
      const account = getAccount(accounts, item.accountId, caller);
      const group = byAccount.get(account.id) ?? { account, items: new Map() };
      group.items.set(`${item.uid} ${item.mailbox}`, item);
      byAccount.set(account.id, group);
    }
    for (const group of byAccount.values()) this.accounts.push({ account: group.account, items: [...group.items.values()] });
    this.total = this.accounts.reduce((sum, group) => sum + group.items.length, 0);
  }

  /** Notes what became of a message: where it went, or null when it was not there. The others go on. */
  note(item: MessageRef, outcome: Record<string, unknown> | null): void {
    if (outcome) this.results.push({ ...item, ...outcome });
    else this.missing.push(item);
  }

  /**
   * Ends the batch at the step that failed, and says with its error what became of the other messages. Told
   * about the one alone, a caller takes the whole batch for undone and gives it again. `failed` is how many
   * messages the step was about: none when it was to make the folder for them.
   */
  stop(failed: 0 | 1 = 1): (err: unknown) => never {
    return (err) => {
      const done = this.results.length;
      const rest = this.total - done - this.missing.length - failed;
      throw withMore(err, [
        ...(done > 0 ? [`Before that, ${done} of the ${this.total} messages had been ${this.verb}: ${named(this.results)}.`] : []),
        ...(this.missing.length > 0 ? [notThere(this.missing)] : []),
        ...(this.total === rest ? [`No message was ${this.verb}.`] : rest > 0 ? ["The remaining messages were not touched."] : []),
      ]);
    };
  }

  /** What the caller is told of the messages at the end: a 404 when not one of them was there. */
  answer(): { count: number; results: Batch["results"]; missing: MessageRef[] } {
    if (this.results.length === 0) throw new HTTPException(404, { message: `${notThere(this.missing)} Nothing was ${this.verb}.` });
    return { count: this.results.length, results: this.results, missing: this.missing };
  }
}

/** Messages as an answer names them. */
function named(messages: readonly MessageRef[]): string {
  return messages.map(({ accountId, mailbox, uid }) => `${mailbox}#${uid} of ${accountId}`).join(", ");
}

function notThere(messages: readonly MessageRef[]): string {
  return `${named(messages)} ${messages.length === 1 ? "is" : "are"} not there: moved or deleted before, or in another mailbox.`;
}

const CategorizeRequestSchema = z.object({
  items: z.array(z.object({
    accountId: z.string().min(1),
    mailbox: z.string().min(1),
    uid: z.number().int().positive(),
    category: z.string().min(1),
    note: z.string().optional(),
  })).min(1),
});

// Per-user account access (mail/calendar/contacts share accountAllowsUser +
// getAccount from account-access.ts).

/**
 * Build the mail-service Hono app.
 *
 * Mounts every `/api/*` route (accounts, mailboxes, messages, drafts,
 * calendar, contacts) plus `/health`. When `authToken` is provided, every
 * non-health request must carry `Authorization: Bearer <token>`; otherwise
 * the service runs open and should only be reachable on a private network.
 *
 * `store` owns the on-disk draft and category persistence at
 * `MailServiceRuntimeConfig.dataPath`.
 *
 * `refreshAccounts`, when given, runs before every request (LiveAccounts.refresh: it
 * re-reads the accounts overlay at most every few seconds and updates `accounts` in place).
 */
export function createApp(opts: { accounts: MailAccountConfig[]; store: DraftStore; authToken?: string; refreshAccounts?: () => Promise<void> }) {
  const app = new Hono();

  const refreshAccounts = opts.refreshAccounts;
  if (refreshAccounts) {
    app.use("*", async (_c, next) => {
      await refreshAccounts();
      await next();
    });
  }

  app.use("*", async (c, next) => {
    // /health must stay unauthenticated: the container healthcheck (and any
    // orchestration `--wait`) calls it without a bearer token, and a mandatory
    // token would otherwise leave the service permanently "unhealthy".
    if (!opts.authToken || c.req.path === "/health") {
      await next();
      return;
    }
    const auth = c.req.header("authorization") ?? "";
    if (auth !== `Bearer ${opts.authToken}`) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
  });

  app.get("/health", (c) => c.json({ ok: true, accounts: opts.accounts.length }));

  app.get("/api/accounts", (c) => {
    const user = mailCaller((name) => c.req.header(name));
    return c.json(opts.accounts.filter((a) => accountAllowsUser(a, user)).map((account) => ({
      id: account.id,
      address: account.address,
      displayName: account.displayName,
      allowedUsers: account.allowedUsers ?? [],
    })));
  });

  app.get("/api/accounts/:accountId/mailboxes", async (c) => {
    const account = getAccount(opts.accounts, c.req.param("accountId"), mailCaller((name) => c.req.header(name)));
    const client = new MailAccountClient(account);
    return c.json(await client.listMailboxes());
  });

  app.post("/api/mailboxes", async (c) => {
    const body = MailboxCreateSchema.parse(await c.req.json());
    const account = getAccount(opts.accounts, body.accountId, mailCaller((name) => c.req.header(name)));
    const client = new MailAccountClient(account);
    const mailbox = await client.createMailbox(body.path);
    return c.json(mailbox, 201);
  });

  app.delete("/api/mailboxes", async (c) => {
    const body = MailboxDeleteSchema.parse(await c.req.json());
    const account = getAccount(opts.accounts, body.accountId, mailCaller((name) => c.req.header(name)));
    const client = new MailAccountClient(account);
    const deleted = await client.deleteMailbox(body.path);
    return c.json(deleted);
  });

  app.post("/api/messages/search", async (c) => {
    const body = SearchRequestSchema.parse(await c.req.json());
    const user = mailCaller((name) => c.req.header(name));
    // A named account resolves like every other route: by id or address, 404 when unknown, 403
    // when not the caller's. Filtering the list by id instead searched nothing for an address
    // or a typo, and answered "no messages matched".
    const targetAccounts = body.accountIds?.length
      ? [...new Map(body.accountIds.map((id) => getAccount(opts.accounts, id, user)).map((account) => [account.id, account])).values()]
      : opts.accounts.filter((account) => accountAllowsUser(account, user));

    // A query nobody can read is refused here, before the first account is asked and blamed for it.
    GmailQueryParser.parse(body.query);

    const summaries: MailSummary[] = [];
    const counts: MailboxSearchCount[] = [];
    for (const account of targetAccounts) {
      const client = new MailAccountClient(account);
      // Envelope/bodyStructure-based listing — no full RFC822 download (B17).
      const items = await client.searchSummaries(body.query, body.mailboxes, body.limit, counts).catch((err: unknown) => {
        // A list without this account would read as the whole. The caller learns how to get at the others.
        const others = targetAccounts.filter((other) => other !== account).map((other) => other.id);
        throw withMore(err, others.length === 0 ? [] : [
          `The account ${account.id} could not be searched, so nothing is listed for the others either. To search them without it, name them in accountIds: ${others.join(", ")}.`,
        ]);
      });
      for (const item of items) {
        const category = await opts.store.getCategory({ accountId: item.accountId, mailbox: item.mailbox, uid: item.uid });
        summaries.push({ ...item, categories: category ? [category.category] : [], note: category?.note });
      }
    }

    summaries.sort((left, right) => new Date(right.date).getTime() - new Date(left.date).getTime());
    const messages = summaries.slice(0, body.limit);
    return body.withCounts ? c.json({ messages, counts }) : c.json(messages);
  });

  app.post("/api/messages/read", async (c) => {
    const body = ReadRequestSchema.parse(await c.req.json());
    const account = getAccount(opts.accounts, body.accountId, mailCaller((name) => c.req.header(name)));
    const client = new MailAccountClient(account);
    const message = await client.readMessage(body.mailbox, body.uid);
    if (!message) {
      return c.json({ error: "Message not found" }, 404);
    }
    const parsed = await EmailParser.parse(message);
    const category = await opts.store.getCategory({ accountId: parsed.accountId, mailbox: parsed.mailbox, uid: parsed.uid });
    return c.json({
      ...parsed,
      categories: category ? [category.category] : [],
      note: category?.note,
    });
  });

  app.post("/api/messages/attachment", async (c) => {
    const body = AttachmentRequestSchema.parse(await c.req.json());
    const account = getAccount(opts.accounts, body.accountId, mailCaller((name) => c.req.header(name)));
    const message = await new MailAccountClient(account).readMessage(body.mailbox, body.uid);
    if (!message) {
      return c.json({ error: "Message not found" }, 404);
    }
    const { count, found } = await EmailParser.attachment(message, body.index);
    if (!found) {
      return c.json({ error: `Message ${body.uid} has ${count} attachment(s); there is no attachment ${body.index}.` }, 404);
    }
    if (found.content.length > ATTACHMENT_MAX_BYTES) {
      return c.json({ error: `Attachment ${body.index} is ${found.content.length} bytes, over the ${ATTACHMENT_MAX_BYTES}-byte limit.` }, 413);
    }
    return c.json({ accountId: account.id, ...found.attachment, contentBase64: found.content.toString("base64") });
  });

  app.post("/api/messages/move", async (c) => {
    const body = MessageMoveSchema.parse(await c.req.json());
    const batch = new Batch("moved", body.items, opts.accounts, mailCaller((name) => c.req.header(name)));
    for (const { account, items } of batch.accounts) {
      const client = new MailAccountClient(account);
      await client.onOneConnection(async () => {
        // The folder made or found is the one the messages go to, also where others bear its name.
        const destination = !body.createDestination ? body.destinationMailbox
          : (await client.createMailbox(body.destinationMailbox).catch((err: unknown) => {
            const failure = `Creating the mailbox ${body.destinationMailbox} in the account ${account.id} failed: ${reason(err)}`;
            return batch.stop(0)(new Error(failure, { cause: err }));
          })).path;
        for (const item of items) {
          const moved = await client.moveMessage(item.mailbox, item.uid, destination).catch(batch.stop());
          batch.note(item, moved && { destinationMailbox: moved.destination });
        }
      });
    }
    return c.json({ ok: true, destinationMailbox: body.destinationMailbox, ...batch.answer() });
  });

  app.post("/api/messages/delete", async (c) => {
    const body = MessageDeleteSchema.parse(await c.req.json());
    const batch = new Batch("deleted", body.items, opts.accounts, mailCaller((name) => c.req.header(name)));
    for (const { account, items } of batch.accounts) {
      const client = new MailAccountClient(account);
      await client.onOneConnection(async () => {
        for (const item of items) {
          const deleted = await client.deleteMessage(item.mailbox, item.uid, body.permanent).catch(batch.stop());
          batch.note(item, deleted && { movedToTrash: deleted.movedToTrash, destinationMailbox: deleted.destination ?? null });
        }
      });
    }
    return c.json({ ok: true, permanent: body.permanent, ...batch.answer() });
  });

  app.post("/api/messages/categorize", async (c) => {
    const body = CategorizeRequestSchema.parse(await c.req.json());
    const user = mailCaller((name) => c.req.header(name));
    // Authorize every item before writing any state. This keeps a mixed-account
    // batch atomic: an unauthorized item cannot leave earlier categories changed.
    for (const item of body.items) {
      getAccount(opts.accounts, item.accountId, user);
    }
    const now = new Date().toISOString();
    await opts.store.categorize(body.items.map((item) => ({ ...item, updatedAt: now })));
    return c.json({ ok: true, count: body.items.length });
  });

  app.post("/api/drafts", async (c) => {
    const { attachments, ...body } = DraftCreateSchema.parse(await c.req.json());
    const caller = mailCaller((name) => c.req.header(name));
    getAccount(opts.accounts, body.accountId, caller);
    const files = attachments ? { attachments: draftAttachments(attachments) } : {};
    const thread = body.replyTo ? await replyThread(opts.accounts, body.replyTo, caller) : {};
    const draft = await opts.store.createDraft({ ...body, ...thread, ...files });
    return c.json(publicDraft(draft), 201);
  });

  app.get("/api/drafts/:draftId", async (c) => {
    const draft = await opts.store.getDraft(c.req.param("draftId"));
    if (!draft) return c.json({ error: "Draft not found" }, 404);
    getAccount(opts.accounts, draft.accountId, mailCaller((name) => c.req.header(name))); // 403 if not owned
    return c.json(publicDraft(draft));
  });

  app.patch("/api/drafts/:draftId", async (c) => {
    const existing = await opts.store.getDraft(c.req.param("draftId"));
    if (!existing) return c.json({ error: "Draft not found" }, 404);
    const caller = mailCaller((name) => c.req.header(name));
    getAccount(opts.accounts, existing.accountId, caller); // 403 if not owned
    const { attachments, ...patch } = DraftUpdateSchema.parse(await c.req.json());
    // A list given replaces the draft's files; [] removes them.
    const files = attachments ? { attachments: draftAttachments(attachments) } : {};
    const thread = patch.replyTo ? await replyThread(opts.accounts, patch.replyTo, caller) : {};
    const draft = await opts.store.updateDraft(c.req.param("draftId"), { ...patch, ...thread, ...files });
    if (!draft) return c.json({ error: "Draft not found" }, 404);
    return c.json(publicDraft(draft));
  });

  app.post("/api/drafts/:draftId/send", async (c) => {
    const draft = await opts.store.getDraft(c.req.param("draftId"));
    if (!draft) return c.json({ error: "Draft not found" }, 404);
    if (draft.status === "sent") return c.json({ error: "Draft already sent" }, 409);
    const account = getAccount(opts.accounts, draft.accountId, mailCaller((name) => c.req.header(name)));
    const sent = await sendDraft(account, draft);
    // Marked sent before the copy is filed: a copy that fails must not leave a draft that sends again.
    const updated = await opts.store.markDraftSent(draft.id);
    const sentCopy = await fileSentCopy(account, sent.copy);
    return c.json(updated ? { ...publicDraft(updated), sentCopy } : updated);
  });

  app.route("", calendarRoutes(opts.accounts));
  app.route("", contactsRoutes(opts.accounts));

  app.onError((err, c) => {
    log.error({ err }, "mail service request failed");
    if (err instanceof HTTPException) {
      // JSON, like every other error here: the gateway reads `error` from a JSON body, and the
      // plain-text body getResponse() sends reached the agent as a bare "HTTP 404".
      return c.json({ error: err.message }, err.status);
    }
    // A request that fails its schema is the caller's to fix, and the agent reads which field and why;
    // as a 500 it got the schema's whole issue list as one JSON string.
    if (err instanceof z.ZodError) {
      return c.json({ error: err.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ") }, 400);
    }
    return c.json({ error: reason(err) }, 500);
  });

  return app;
}