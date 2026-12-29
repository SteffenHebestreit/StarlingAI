import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { logAudit } from "../audit/logger.js";
import { childLogger } from "../logger.js";
import { scanBytes } from "../storage/scanner.js";
import { registerTool, type ToolContext, type ToolResult } from "./registry.js";
import { callMailService, formatMailServiceError, ok, fail, type MailServiceResponse } from "./mail-service-client.js";
import {
  accessSecretsHidden,
  screenEmails,
  withheldAttachmentError,
  withheldEnvelope,
  withheldListingNotice,
  withheldReadNotice,
  type EmailForCheck,
} from "./mail-access-check.js";
import { resolveWorkspaceWritePath } from "./workspace-path.js";
import { readWorkspaceFileOrUpload } from "./workspace-or-upload.js";
import { currentRequestContext } from "../runtime/request-context.js";
import { rootSessionOf } from "../agent/session-ids.js";

const log = childLogger("tool:mail");

function parseStringArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value.map((item) => String(item));
  return [String(value)];
}

type MessageSummary = Record<string, unknown>;

interface MailboxCount {
  accountId: string;
  mailbox: string;
  matched: number;
  exists: number | null;
}

/** The messages of one part of the answer to a move or a delete: `results`, those done, or `missing`. */
function messagesOf(body: Record<string, unknown>, part: "results" | "missing"): Array<Record<string, unknown>> {
  return Array.isArray(body[part]) ? body[part] as Array<Record<string, unknown>> : [];
}

/** The messages of a move or a delete that were not there, as a sentence behind the answer; nothing when all were. */
function missingNote(body: Record<string, unknown>): string {
  const missing = messagesOf(body, "missing").map((item) => `${String(item["mailbox"])}#${String(item["uid"])} of ${String(item["accountId"])}`);
  return missing.length === 0 ? "" : ` Not there: ${missing.join(", ")}, moved or deleted before or in another mailbox.`;
}

/** The listing and, from a mail service that sends them, how many each mailbox matched and holds. */
function searchResult(response: MailServiceResponse<unknown>): { messages: MessageSummary[]; counts: MailboxCount[] } {
  const body = response.body;
  if (Array.isArray(body)) return { messages: body as MessageSummary[], counts: [] };
  const record = (body ?? {}) as { messages?: unknown; counts?: unknown };
  return {
    messages: Array.isArray(record.messages) ? record.messages as MessageSummary[] : [],
    counts: Array.isArray(record.counts) ? record.counts as MailboxCount[] : [],
  };
}

function messageLine(message: MessageSummary): string {
  const attachments = Number(message["attachmentCount"] ?? 0);
  const attachmentNote = attachments > 0 ? ` — ${attachments} attachment${attachments === 1 ? "" : "s"}` : "";
  const subject = message["withheld"] ? "(subject withheld)" : String(message["subject"]);
  return `- [${String(message["accountId"])}] ${subject} from ${String(message["from"])} (${String(message["mailbox"])}#${String(message["uid"])} on ${String(message["date"])})${attachmentNote}`;
}

/** What the access check reads of a listed message: its subject and preview, all a listing carries. */
function listedForCheck(message: MessageSummary): EmailForCheck {
  return { from: String(message["from"] ?? ""), subject: String(message["subject"] ?? ""), text: String(message["textPreview"] ?? "") };
}

/** What the access check reads of a read message: also its HTML, for the links, and its attachments' names. */
function readForCheck(message: Record<string, unknown>): EmailForCheck {
  const attachments = Array.isArray(message["attachments"]) ? message["attachments"] as Array<Record<string, unknown>> : [];
  return {
    from: String(message["from"] ?? ""),
    subject: String(message["subject"] ?? ""),
    text: String(message["textBody"] ?? ""),
    ...(typeof message["html"] === "string" ? { html: message["html"] } : {}),
    attachmentNames: attachments.map((entry) => String(entry?.["filename"] ?? "")).filter(Boolean),
  };
}

/**
 * A listing with every message that gives access to an account, or could not be checked, cut to
 * its envelope (tools/mail-access-check.ts), and the note that says so. The envelope also replaces
 * the message in the metadata, which the audit log and the transcript keep.
 */
async function screenListing(messages: MessageSummary[], ctx: ToolContext, tool: string): Promise<{ messages: MessageSummary[]; notice: string }> {
  const verdicts = await screenEmails(messages.map(listedForCheck), { signal: ctx.signal, sessionId: ctx.sessionId, tool });
  return {
    messages: messages.map((message, i) => {
      const verdict = verdicts[i] ?? "unchecked";
      return verdict === "shown" ? message : withheldEnvelope(message, verdict);
    }),
    notice: withheldListingNotice(verdicts),
  };
}

/**
 * One line per mailbox searched: what matched, what is listed, what the mailbox holds. A listing
 * stops at `limit`; read without these, 50 listed messages were reported as "the mailbox holds 48".
 */
function coverageLines(messages: MessageSummary[], counts: MailboxCount[]): string[] {
  return counts.map((count) => {
    const listed = messages.filter((message) => message["accountId"] === count.accountId && message["mailbox"] === count.mailbox).length;
    const listing = count.matched === 0 ? "" : listed < count.matched ? `, the newest ${listed} listed` : ", all listed";
    const holds = count.exists === null ? "" : `; the mailbox holds ${count.exists}`;
    return `${count.accountId}/${count.mailbox}: ${count.matched} matched${listing}${holds}.`;
  });
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The attachments section of a read message. "none" is said outright: with no section at all, an
 * agent asked for "the document in that mail" reported a 400 KB PDF as missing.
 */
function attachmentLines(attachments: unknown): string[] {
  if (!Array.isArray(attachments)) return [];
  if (attachments.length === 0) return ["", "Attachments: none."];
  return [
    "",
    `Attachments (${attachments.length}) — mail_save_attachment saves one into the workspace by its number; extract_file_content then reads it:`,
    ...attachments.map((entry: Record<string, unknown>, position: number) => {
      const index = typeof entry["index"] === "number" ? entry["index"] : position + 1;
      const embedded = entry["embedded"] === true ? " — shown inside the message body (a logo or inline picture)" : "";
      return `${index}. ${String(entry["filename"] ?? "")} (${String(entry["contentType"] ?? "")}, ${formatBytes(Number(entry["size"] ?? 0))})${embedded}`;
    }),
  ];
}

/** A path segment from an account id or mailbox name: no separators, nothing to climb with. */
function pathSegment(value: string): string {
  return value.replace(/[^\w.@-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "_";
}

/** The attachment's own name, kept recognisable: its last segment, no leading dots, no separators. */
function attachmentFileName(filename: string, index: number): string {
  return basename(filename.replace(/\\/g, "/")).replace(/[^\p{L}\p{N}_.-]+/gu, "_").replace(/^\.+/, "").slice(-180) || `attachment-${index}`;
}

registerTool({
  name: "mail_list_accounts",
  description: "List configured mail accounts from the headless mail service.",
  embeddingDescription: "List, show, enumerate available mail accounts or mailboxes configured. Verfügbare Mail-Konten auflisten, E-Mail-Konten anzeigen, konfigurierte Postfächer. Account discovery.",
  parameters: { type: "object", properties: {} },
  async execute(): Promise<ToolResult> {
    const response = await callMailService<Array<{ id: string; address: string; displayName?: string }>>("/api/accounts");
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    const accounts = response.body ?? [];
    const output = accounts.length === 0
      ? "No mail accounts are configured."
      : accounts.map((account) => `- ${account.id}: ${account.displayName ?? account.address} <${account.address}>`).join("\n");
    return ok(output, { accounts });
  },
});

registerTool({
  name: "mail_list_mailboxes",
  description: "List mailboxes for a configured mail account.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string", description: "Configured mail account ID." },
    },
    required: ["accountId"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const accountId = String(args["accountId"] ?? "").trim();
    if (!accountId) return fail("accountId is required");
    const response = await callMailService<Array<{ path: string; name: string; specialUse?: string | null }>>(`/api/accounts/${encodeURIComponent(accountId)}/mailboxes`);
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    const mailboxes = response.body ?? [];
    return ok(mailboxes.map((mailbox) => `- ${mailbox.path}${mailbox.specialUse ? ` (${mailbox.specialUse})` : ""}`).join("\n") || "No mailboxes found.", { accountId, mailboxes });
  },
});

registerTool({
  name: "mail_create_mailbox",
  description: "Create a mailbox or folder for a configured mail account.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string", description: "Configured mail account ID." },
      path: { type: "string", description: "Mailbox path to create, for example 'Projects/Invoices'." },
    },
    required: ["accountId", "path"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const accountId = String(args["accountId"] ?? "").trim();
    const path = String(args["path"] ?? "").trim();
    if (!accountId || !path) return fail("accountId and path are required");
    const response = await callMailService<Record<string, unknown>>("/api/mailboxes", {
      method: "POST",
      body: JSON.stringify({ accountId, path }),
    });
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    return ok(`Mailbox '${String(response.body["path"] ?? path)}' is available for account ${accountId}.`, { mailbox: response.body });
  },
});

registerTool({
  name: "mail_delete_mailbox",
  description: "Delete an empty mailbox or folder for a configured mail account.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string", description: "Configured mail account ID." },
      path: { type: "string", description: "Mailbox path to delete." },
    },
    required: ["accountId", "path"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const accountId = String(args["accountId"] ?? "").trim();
    const path = String(args["path"] ?? "").trim();
    if (!accountId || !path) return fail("accountId and path are required");
    const response = await callMailService<Record<string, unknown>>("/api/mailboxes", {
      method: "DELETE",
      body: JSON.stringify({ accountId, path }),
    });
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    return ok(`Mailbox '${String(response.body["path"] ?? path)}' deleted for account ${accountId}.`, { mailbox: response.body });
  },
});

registerTool({
  name: "mail_search",
  description: "Search messages across one or more configured mail accounts.",
  embeddingDescription: "Search, find, look up, query emails or mail messages. E-Mails durchsuchen, Nachrichten finden, Postfach durchsuchen. Find mail by sender, subject, content, date.",
  parameters: {
    type: "object",
    properties: {
      accountIds: {
        oneOf: [
          { type: "array", items: { type: "string" } },
          { type: "string" },
        ],
        description: "One account ID or an array of account IDs. Omit to search all accounts.",
      },
      mailboxes: {
        oneOf: [
          { type: "array", items: { type: "string" } },
          { type: "string" },
        ],
        description: "One mailbox or an array of mailboxes. Defaults to INBOX, or to the folder the query names (in:sent).",
      },
      query: { type: "string", description: "Gmail-style search query." },
      limit: { type: "number", description: "Maximum number of messages to return.", default: 20 },
    },
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const response = await callMailService<unknown>("/api/messages/search", {
      method: "POST",
      body: JSON.stringify({
        accountIds: parseStringArray(args["accountIds"]),
        mailboxes: parseStringArray(args["mailboxes"]),
        query: String(args["query"] ?? ""),
        limit: Number(args["limit"] ?? 20),
        withCounts: true,
      }),
    });
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    const { counts, messages: found } = searchResult(response);
    const { messages, notice } = await screenListing(found, ctx, "mail_search");
    const output = [
      ...coverageLines(messages, counts),
      ...(messages.length === 0 ? ["No messages matched the query."] : messages.map(messageLine)),
      ...(notice ? [notice] : []),
    ].join("\n");
    return ok(output, { messages, counts });
  },
});

registerTool({
  name: "mail_list_unread",
  description: "List unread messages across one or more configured mail accounts.",
  embeddingDescription: "List, show, check unread emails or new messages in inbox. Ungelesene E-Mails anzeigen, neue Nachrichten prüfen, Posteingang checken. Unread inbox overview.",
  parameters: {
    type: "object",
    properties: {
      accountIds: {
        oneOf: [
          { type: "array", items: { type: "string" } },
          { type: "string" },
        ],
        description: "One account ID or an array of account IDs. Omit to search all accounts.",
      },
      limit: { type: "number", description: "Maximum unread messages to return.", default: 20 },
    },
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const response = await callMailService<unknown>("/api/messages/search", {
      method: "POST",
      body: JSON.stringify({
        accountIds: parseStringArray(args["accountIds"]),
        query: "is:unread",
        limit: Number(args["limit"] ?? 20),
        withCounts: true,
      }),
    });
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    const { counts, messages: found } = searchResult(response);
    const { messages, notice } = await screenListing(found, ctx, "mail_list_unread");
    const output = [
      ...coverageLines(messages, counts),
      ...(messages.length === 0 ? ["No unread messages found."] : messages.map(messageLine)),
      ...(notice ? [notice] : []),
    ].join("\n");
    return ok(output, { messages, counts });
  },
});

registerTool({
  name: "mail_read",
  description: "Read a specific mail message by account, mailbox, and UID.",
  embeddingDescription: "Read, open, view, display the full content of an email message. E-Mail öffnen, Nachricht lesen, Mailinhalt anzeigen. Get full message body and headers.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string" },
      mailbox: { type: "string" },
      uid: { type: "number" },
    },
    required: ["accountId", "mailbox", "uid"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const accountId = String(args["accountId"] ?? "").trim();
    const mailbox = String(args["mailbox"] ?? "").trim();
    const uid = Number(args["uid"] ?? 0);
    if (!accountId || !mailbox || !Number.isInteger(uid) || uid <= 0) {
      return fail("accountId, mailbox, and positive integer uid are required");
    }
    const response = await callMailService<Record<string, unknown>>("/api/messages/read", {
      method: "POST",
      body: JSON.stringify({ accountId, mailbox, uid }),
    });
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    const message = response.body;
    const [verdict = "unchecked"] = await screenEmails([readForCheck(message)], { signal: ctx.signal, sessionId: ctx.sessionId, tool: "mail_read" });
    if (verdict !== "shown") {
      // A success, not a failure: the read worked, and an error would only be retried.
      return ok([
        "Subject: (withheld)",
        `From: ${String(message["from"] ?? "")}`,
        `To: ${String(message["to"] ?? "")}`,
        `Date: ${String(message["date"] ?? "")}`,
        "",
        withheldReadNotice(verdict),
      ].join("\n"), { message: withheldEnvelope(message, verdict) });
    }
    const output = [
      `Subject: ${String(message["subject"] ?? "")}`,
      `From: ${String(message["from"] ?? "")}`,
      `To: ${String(message["to"] ?? "")}`,
      `Date: ${String(message["date"] ?? "")}`,
      "",
      String(message["textBody"] ?? ""),
      ...attachmentLines(message["attachments"]),
    ].join("\n");
    return ok(output, { message });
  },
});

registerTool({
  name: "mail_save_attachment",
  description: "Save one attachment of a mail message into the workspace, virus-scanned, so extract_file_content can read it. index is the attachment number mail_read lists.",
  embeddingDescription: "Save, download, open an email attachment: a PDF, form, or document attached to a mail. E-Mail-Anhang speichern, Anhang herunterladen, angehängtes Dokument oder Formular öffnen. Attachment to workspace file.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string" },
      mailbox: { type: "string" },
      uid: { type: "number" },
      index: { type: "number", description: "Attachment number as mail_read lists it (1 = first).", default: 1 },
    },
    required: ["accountId", "mailbox", "uid"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const accountId = String(args["accountId"] ?? "").trim();
    const mailbox = String(args["mailbox"] ?? "").trim();
    const uid = Number(args["uid"] ?? 0);
    const index = Number(args["index"] ?? 1);
    if (!accountId || !mailbox || !Number.isInteger(uid) || uid <= 0 || !Number.isInteger(index) || index <= 0) {
      return fail("accountId, mailbox, a positive integer uid and a positive integer index are required");
    }
    const attachmentCall = callMailService<Record<string, unknown>>("/api/messages/attachment", {
      method: "POST",
      body: JSON.stringify({ accountId, mailbox, uid, index }),
    });
    // The attachment of an email that gives access is withheld with it: saved, extract_file_content
    // would hand the model the recovery codes its mail_read withheld. The message is read beside the
    // attachment, so the check adds only its own time; one that cannot be read is not saved.
    const messageRead = accessSecretsHidden()
      ? callMailService<Record<string, unknown>>("/api/messages/read", {
        method: "POST",
        body: JSON.stringify({ accountId, mailbox, uid }),
      }).catch(() => undefined)
      : undefined;
    const response = await attachmentCall;
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    if (messageRead) {
      const read = await messageRead;
      const [verdict = "unchecked"] = read && read.status < 400
        ? await screenEmails([readForCheck(read.body)], { signal: ctx.signal, sessionId: ctx.sessionId, tool: "mail_save_attachment" })
        : [];
      if (verdict !== "shown") return fail(withheldAttachmentError(verdict));
    }
    const filename = String(response.body["filename"] ?? `attachment-${index}`);
    const contentType = String(response.body["contentType"] ?? "application/octet-stream");
    const bytes = Buffer.from(String(response.body["contentBase64"] ?? ""), "base64");

    const owner = String(response.body["accountId"] ?? accountId);
    const relativeTarget = `mail-attachments/${pathSegment(owner)}/${pathSegment(mailbox)}-${uid}/${attachmentFileName(filename, index)}`;
    // Mail is the commonest way malware arrives. The same fail-closed scan every upload passes
    // runs before the file lands where agents read and the workspace serves it.
    try {
      const verdict = await scanBytes(bytes);
      if (verdict.oversize) {
        logAudit("upload_oversize_rejected", { key: relativeTarget, size: bytes.length, route: "mail_save_attachment" }, { sessionId: ctx.sessionId, severity: "warn" });
        return fail("The attachment was not saved: it is too large to virus-scan.");
      }
      if (!verdict.clean) {
        logAudit("upload_infected", { key: relativeTarget, signature: verdict.signature ?? "unknown", route: "mail_save_attachment" }, { sessionId: ctx.sessionId, severity: "warn" });
        return fail(`The attachment was not saved: the virus scan found ${verdict.signature ?? "malware"}.`);
      }
    } catch (err) {
      logAudit("upload_scan_failed", { key: relativeTarget, error: err instanceof Error ? err.message : String(err), route: "mail_save_attachment" }, { sessionId: ctx.sessionId, severity: "error" });
      return fail("The attachment was not saved: virus scanning is unavailable right now.");
    }

    let target: { resolved: string; relativePath: string };
    try {
      target = resolveWorkspaceWritePath(relativeTarget, ctx.workspacePath);
    } catch {
      return fail("The attachment's file name does not resolve inside the workspace.");
    }
    try {
      await mkdir(dirname(target.resolved), { recursive: true });
      await writeFile(target.resolved, bytes);
    } catch (err) {
      return fail(`The attachment could not be written: ${err instanceof Error ? err.message : String(err)}`);
    }
    log.info({ path: target.relativePath, bytes: bytes.length }, "mail_save_attachment wrote the attachment");
    return ok(
      `Saved attachment ${index} of message ${uid}, ${filename} (${contentType}, ${formatBytes(bytes.length)}), to ${target.relativePath}. Read it with extract_file_content and that path.`,
      // savedPath: a file this call wrote, which the run counts as written; no outputPath, as the
      // attachment is no deliverable of the turn to attach to its reply or to probe.
      { path: target.relativePath, savedPath: target.relativePath, filename, contentType, size: bytes.length },
    );
  },
});

// ── A draft's files and the message it answers ───────────────────────────────
//
// Asked to send a signed agreement back to its sender (session 0d8f2d93), the mail agent could
// write the reply and not attach the file: a draft carried text only, and a reply named its message
// by a made-up "account:mailbox:uid" In-Reply-To no mail client could thread. Now a draft carries
// workspace files and chat uploads, and a reply the answered message's own Message-ID.

/** Most files one draft carries, and their size together: the mail service's own limits (packages/mail-service app.ts). */
export const DRAFT_ATTACHMENTS_MAX = 10;
export const DRAFT_ATTACHMENTS_MAX_BYTES = 15 * 1024 * 1024;

const ATTACHMENTS_PARAMETER = {
  type: "array",
  items: { type: "string" },
  description: "Files to send with the mail: workspace paths or chat uploads (uploads/...), e.g. a signed PDF. "
    + `Each is attached as it is when the draft is saved; at most ${DRAFT_ATTACHMENTS_MAX} files, ${formatBytes(DRAFT_ATTACHMENTS_MAX_BYTES)} together.`,
};
const REPLY_TO_PARAMETER = {
  type: "object",
  properties: { mailbox: { type: "string" }, uid: { type: "integer" } },
  required: ["mailbox", "uid"],
  description: "The message this draft answers, by the mailbox and uid mail_search and mail_read list (INBOX#123 is mailbox INBOX, uid 123): "
    + "the reply goes into that message's thread.",
};

interface DraftFile { filename: string; contentType: string; contentBase64: string }

/** The files `paths` name, read as the other file tools read them; the reason the first that cannot be attached cannot. */
async function readDraftFiles(paths: readonly string[], ctx: ToolContext): Promise<{ files: DraftFile[] } | { error: string }> {
  if (paths.length > DRAFT_ATTACHMENTS_MAX) return { error: `A draft carries at most ${DRAFT_ATTACHMENTS_MAX} files; ${paths.length} were given.` };
  const { inferArtifactContentType } = await import("./filesystem.js");
  const files: DraftFile[] = [];
  let total = 0;
  for (const path of paths) {
    const read = await readWorkspaceFileOrUpload(path, ctx.workspacePath, { maxBytes: DRAFT_ATTACHMENTS_MAX_BYTES - total });
    if (!read.ok) {
      const named = read.relativePath ?? path;
      const why = read.reason === "missing" ? `there is no file ${named} in the workspace or the chat's uploads`
        : read.reason === "directory" ? `${named} is a folder; attach the files in it`
          : read.reason === "too_large" ? `with ${named} the files come to more than ${formatBytes(DRAFT_ATTACHMENTS_MAX_BYTES)}, the most one mail carries`
            : `${named} cannot be attached: it is outside the workspace or a protected file`;
      return { error: `Not saved: ${why}.` };
    }
    total += read.bytes.length;
    files.push({ filename: basename(read.relativePath), contentType: inferArtifactContentType(read.relativePath), contentBase64: read.bytes.toString("base64") });
  }
  return { files };
}

/** The message a draft answers, from the call's replyTo; undefined when none is given, a reason when it is malformed. */
function replyToArg(value: unknown, accountId: string): { mailbox: string; uid: number; accountId: string } | undefined | { error: string } {
  if (value === undefined || value === null) return undefined;
  const record = typeof value === "object" ? value as Record<string, unknown> : {};
  const mailbox = String(record["mailbox"] ?? "").trim();
  const uid = Number(record["uid"]);
  if (!mailbox || !Number.isInteger(uid) || uid <= 0) return { error: "replyTo needs the answered message's mailbox and uid, as mail_search lists them (INBOX#123: mailbox INBOX, uid 123)." };
  return { accountId, mailbox, uid };
}

/** What a draft carries and answers, for a tool result: ", attaching a.pdf (25 KB), in reply to INBOX#2210". */
function draftExtras(draft: Record<string, unknown>): string {
  const files = Array.isArray(draft["attachments"]) ? draft["attachments"] as Array<Record<string, unknown>> : [];
  const reply = draft["replyTo"] as Record<string, unknown> | undefined;
  return [
    files.length > 0 ? `, attaching ${files.map((file) => `${String(file["filename"])} (${formatBytes(Number(file["size"] ?? 0))})`).join(", ")}` : "",
    reply ? `, in reply to ${String(reply["mailbox"])}#${String(reply["uid"])}` : "",
  ].join("");
}

/**
 * Where the sender's copy of a sent mail went, for the send's tool result: a person looks for a sent
 * mail in their Sent folder, so the answer can say whether it is there.
 */
function sentCopyNote(sent: Record<string, unknown>): string {
  const copy = sent["sentCopy"] as Record<string, unknown> | undefined;
  if (!copy) return "";
  if (copy["saved"] === true) return ` A copy is in the account's "${String(copy["mailbox"])}" folder.`;
  return ` No copy was filed in the account's Sent folder: ${String(copy["reason"] ?? "unknown reason")}.`;
}

registerTool({
  name: "mail_prepare_draft",
  description: "Create a draft email for a specific configured mail account: a new mail, or a reply (replyTo), with files attached (attachments).",
  embeddingDescription: "Compose, write, draft, create a new email or reply. E-Mail verfassen, Entwurf erstellen, Antwort schreiben, Datei anhängen. Draft outbound mail with subject, body and attachments.",
  parameters: {
    type: "object",
    properties: {
      accountId: { type: "string" },
      to: { type: "array", items: { type: "string" } },
      cc: { type: "array", items: { type: "string" } },
      bcc: { type: "array", items: { type: "string" } },
      subject: { type: "string" },
      textBody: { type: "string" },
      htmlBody: { type: "string" },
      attachments: ATTACHMENTS_PARAMETER,
      replyTo: REPLY_TO_PARAMETER,
    },
    required: ["accountId", "to", "subject", "textBody"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const payload = {
      accountId: String(args["accountId"] ?? "").trim(),
      to: parseStringArray(args["to"]) ?? [],
      cc: parseStringArray(args["cc"]) ?? [],
      bcc: parseStringArray(args["bcc"]) ?? [],
      subject: String(args["subject"] ?? "").trim(),
      textBody: String(args["textBody"] ?? ""),
      htmlBody: args["htmlBody"] ? String(args["htmlBody"]) : undefined,
    };
    if (!payload.accountId || payload.to.length === 0 || !payload.subject || !payload.textBody) {
      return fail("accountId, to, subject, and textBody are required");
    }
    const replyTo = replyToArg(args["replyTo"], payload.accountId);
    if (replyTo && "error" in replyTo) return fail(replyTo.error);
    const paths = parseStringArray(args["attachments"]) ?? [];
    const read = paths.length > 0 ? await readDraftFiles(paths, ctx) : { files: [] };
    if ("error" in read) return fail(read.error);
    log.info({ sessionId: ctx.sessionId, accountId: payload.accountId, to: payload.to, files: read.files.length, reply: replyTo !== undefined }, "mail_prepare_draft executing");
    const response = await callMailService<Record<string, unknown>>("/api/drafts", {
      method: "POST",
      body: JSON.stringify({ ...payload, ...(replyTo ? { replyTo } : {}), ...(read.files.length > 0 ? { attachments: read.files } : {}) }),
    });
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    const draft = response.body;
    return ok(`Draft ${String(draft["id"])} prepared for ${payload.to.join(", ")} with subject "${payload.subject}"${draftExtras(draft)}`, { draft });
  },
});

registerTool({
  name: "mail_update_draft",
  description: "Update an existing mail draft. attachments, when given, replaces the draft's files ([] removes them).",
  parameters: {
    type: "object",
    properties: {
      draftId: { type: "string" },
      to: { type: "array", items: { type: "string" } },
      cc: { type: "array", items: { type: "string" } },
      bcc: { type: "array", items: { type: "string" } },
      subject: { type: "string" },
      textBody: { type: "string" },
      htmlBody: { type: "string" },
      attachments: ATTACHMENTS_PARAMETER,
      replyTo: REPLY_TO_PARAMETER,
    },
    required: ["draftId"],
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const draftId = String(args["draftId"] ?? "").trim();
    if (!draftId) return fail("draftId is required");
    const draftPath = `/api/drafts/${encodeURIComponent(draftId)}`;
    let replyTo: ReturnType<typeof replyToArg>;
    if (args["replyTo"] !== undefined && args["replyTo"] !== null) {
      // The answered message is looked up in the draft's own account.
      const current = await callMailService<Record<string, unknown>>(draftPath);
      if (current.status >= 400) return fail(formatMailServiceError(current));
      replyTo = replyToArg(args["replyTo"], String(current.body["accountId"] ?? ""));
      if (replyTo && "error" in replyTo) return fail(replyTo.error);
    }
    const paths = args["attachments"] !== undefined ? parseStringArray(args["attachments"]) ?? [] : undefined;
    const read = paths && paths.length > 0 ? await readDraftFiles(paths, ctx) : { files: [] };
    if ("error" in read) return fail(read.error);
    const response = await callMailService<Record<string, unknown>>(draftPath, {
      method: "PATCH",
      body: JSON.stringify({
        ...(args["to"] !== undefined ? { to: parseStringArray(args["to"]) ?? [] } : {}),
        ...(args["cc"] !== undefined ? { cc: parseStringArray(args["cc"]) ?? [] } : {}),
        ...(args["bcc"] !== undefined ? { bcc: parseStringArray(args["bcc"]) ?? [] } : {}),
        ...(args["subject"] !== undefined ? { subject: String(args["subject"]) } : {}),
        ...(args["textBody"] !== undefined ? { textBody: String(args["textBody"]) } : {}),
        ...(args["htmlBody"] !== undefined ? { htmlBody: String(args["htmlBody"]) } : {}),
        ...(paths !== undefined ? { attachments: read.files } : {}),
        ...(replyTo ? { replyTo } : {}),
      }),
    });
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    return ok(`Draft ${draftId} updated${draftExtras(response.body)}.`, { draft: response.body });
  },
});

registerTool({
  name: "mail_get_draft",
  description: "Read a prepared mail draft from the headless mail service.",
  parameters: {
    type: "object",
    properties: {
      draftId: { type: "string" },
    },
    required: ["draftId"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const draftId = String(args["draftId"] ?? "").trim();
    if (!draftId) return fail("draftId is required");
    const response = await callMailService<Record<string, unknown>>(`/api/drafts/${encodeURIComponent(draftId)}`);
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    const draft = response.body;
    const files = Array.isArray(draft["attachments"]) ? draft["attachments"] as Array<Record<string, unknown>> : [];
    const reply = draft["replyTo"] as Record<string, unknown> | undefined;
    return ok([
      `Draft ID: ${String(draft["id"] ?? draftId)}`,
      `Account: ${String(draft["accountId"] ?? "")}`,
      `To: ${Array.isArray(draft["to"]) ? (draft["to"] as string[]).join(", ") : ""}`,
      `Subject: ${String(draft["subject"] ?? "")}`,
      `Attachments: ${files.length > 0 ? files.map((file) => `${String(file["filename"])} (${formatBytes(Number(file["size"] ?? 0))})`).join(", ") : "none"}`,
      ...(reply ? [`In reply to: ${String(reply["mailbox"])}#${String(reply["uid"])}`] : []),
      "",
      String(draft["textBody"] ?? ""),
    ].join("\n"), { draft });
  },
});

registerTool({
  name: "mail_categorize",
  description: "Persist local categories and notes for specific mail messages.",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            accountId: { type: "string" },
            mailbox: { type: "string" },
            uid: { type: "number" },
            category: { type: "string" },
            note: { type: "string" },
          },
          required: ["accountId", "mailbox", "uid", "category"],
        },
      },
    },
    required: ["items"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const items = Array.isArray(args["items"]) ? args["items"] : [];
    if (items.length === 0) return fail("items must be a non-empty array");
    const response = await callMailService<Record<string, unknown>>("/api/messages/categorize", {
      method: "POST",
      body: JSON.stringify({ items }),
    });
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    return ok(`Categorized ${String(response.body["count"] ?? items.length)} message(s).`, { result: response.body });
  },
});

registerTool({
  name: "mail_move",
  description: "Move one or more mail messages into another mailbox or folder.",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            accountId: { type: "string" },
            mailbox: { type: "string" },
            uid: { type: "number" },
          },
          required: ["accountId", "mailbox", "uid"],
        },
      },
      destinationMailbox: { type: "string", description: "Mailbox or folder path to move the messages into." },
      createDestination: { type: "boolean", description: "Create the destination mailbox first if it does not exist.", default: false },
    },
    required: ["items", "destinationMailbox"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const items = Array.isArray(args["items"]) ? args["items"] : [];
    const destinationMailbox = String(args["destinationMailbox"] ?? "").trim();
    if (items.length === 0 || !destinationMailbox) return fail("items and destinationMailbox are required");
    const response = await callMailService<Record<string, unknown>>("/api/messages/move", {
      method: "POST",
      body: JSON.stringify({
        items,
        destinationMailbox,
        createDestination: Boolean(args["createDestination"] ?? false),
      }),
    }, items.length);
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    // The folders as the account lists them: the service also finds one by its name alone or in another case.
    const folders = [...new Set(messagesOf(response.body, "results").map((item) => String(item["destinationMailbox"] ?? destinationMailbox)))];
    return ok(`Moved ${String(response.body["count"] ?? items.length)} message(s) to ${folders.join(", ") || destinationMailbox}.${missingNote(response.body)}`, { result: response.body });
  },
});

registerTool({
  name: "mail_delete",
  description: "Delete one or more mail messages. By default this moves them to Trash when the account supports it.",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            accountId: { type: "string" },
            mailbox: { type: "string" },
            uid: { type: "number" },
          },
          required: ["accountId", "mailbox", "uid"],
        },
      },
      permanent: { type: "boolean", description: "If true, permanently delete instead of moving to Trash when possible.", default: false },
    },
    required: ["items"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const items = Array.isArray(args["items"]) ? args["items"] : [];
    if (items.length === 0) return fail("items must be a non-empty array");
    const response = await callMailService<Record<string, unknown>>("/api/messages/delete", {
      method: "POST",
      body: JSON.stringify({
        items,
        permanent: Boolean(args["permanent"] ?? false),
      }),
    }, items.length);
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    const permanent = Boolean(response.body["permanent"] ?? false);
    const count = Number(response.body["count"] ?? items.length);
    // Where an account has no trash folder, and for what lay in it already, the service deletes for good.
    const gone = permanent ? count : messagesOf(response.body, "results").filter((item) => item["movedToTrash"] === false).length;
    const said = [
      ...(gone < count ? [`Moved to Trash ${count - gone} message(s).`] : []),
      ...(gone > 0 ? [`Deleted ${gone} message(s)${permanent ? "" : " for good: the account has no trash folder, or they were in it already"}.`] : []),
    ];
    return ok(`${said.join(" ")}${missingNote(response.body)}`, { result: response.body });
  },
});

/**
 * The messages each turn has sent, by recipients and subject.
 *
 * The mail service sends a draft once; a second draft of the same reply is another draft. In the E2E
 * run of 2026-10-23 a plan gave mail_agent one step to read the customer's mail and the next to answer
 * it. The first run answered it as well, and the second wrote the answer again and sent it: the
 * customer got it twice. So a turn sends one message to the same recipients under the same subject,
 * whichever run of it sends: the turn is the request context's turn id, which every run a turn starts
 * inherits.
 */
const sentByTurn = new Map<string, Array<{ recipients: string; subject: string; draftId: string; at: string }>>();
const SENT_TURNS_KEPT = 256;

function sendTurnKey(ctx: ToolContext): string {
  return currentRequestContext()?.turnId ?? `${rootSessionOf(ctx.sessionId)}@${ctx.turnStartedAt ?? ""}`;
}

function recipientsKey(draft: Record<string, unknown>): string {
  const list = (value: unknown) => Array.isArray(value) ? value.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean) : [];
  return [...new Set([...list(draft["to"]), ...list(draft["cc"]), ...list(draft["bcc"])])].sort().join(",");
}

function subjectKey(subject: unknown): string {
  return String(subject ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

registerTool({
  name: "mail_send_draft",
  // "This tool always requires user approval" read as a send no agent may make: in session 0d8f2d93
  // the mail agent, told by the user to send the draft, never called it and reported the send as
  // impossible. The approval is the call's own: it asks the user before anything goes out.
  description: "Send a prepared mail draft through the configured mail account. The call itself asks the user to approve this send before anything goes out, "
    + "so call it once the user has asked for the mail to be sent; there is no approval to obtain first.",
  embeddingDescription: "Send, dispatch, deliver, transmit an email or message. E-Mail senden, verschicken, abschicken, verschicken. Asks the user to approve the send. Final step after drafting.",
  parameters: {
    type: "object",
    properties: {
      draftId: { type: "string" },
    },
    required: ["draftId"],
  },
  // The card asks about the mail, not the id: who it goes to, what it says, which files go with it.
  // A mail that read an instruction in another mail could otherwise send a workspace file to anyone
  // under an approval that named only "draftId".
  async approvalView(args: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const draftId = String(args["draftId"] ?? "").trim();
    if (!draftId) return undefined;
    const response = await callMailService<Record<string, unknown>>(`/api/drafts/${encodeURIComponent(draftId)}`);
    if (response.status >= 400) return undefined;
    return { mail: draftForApproval(response.body) };
  },
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const draftId = String(args["draftId"] ?? "").trim();
    if (!draftId) return fail("draftId is required");
    log.info({ sessionId: ctx.sessionId, draftId }, "mail_send_draft executing");
    const turn = sendTurnKey(ctx);
    // Unread, the draft is sent as before: the service answers the send itself.
    const pending = await callMailService<Record<string, unknown>>(`/api/drafts/${encodeURIComponent(draftId)}`, { method: "GET" })
      .catch(() => ({ status: 599, body: {} as Record<string, unknown> }));
    const recipients = pending.status < 400 ? recipientsKey(pending.body) : "";
    const subject = pending.status < 400 ? subjectKey(pending.body["subject"]) : "";
    const earlier = recipients ? sentByTurn.get(turn)?.find((sent) => sent.recipients === recipients && sent.subject === subject) : undefined;
    if (earlier) {
      logAudit("guardrail_flagged", { type: "mail_send_repeat_refused", draftId, earlierDraftId: earlier.draftId }, { sessionId: ctx.sessionId, severity: "warn" });
      return fail(`Not sent: this turn already sent draft ${earlier.draftId} to ${recipients} with the subject "${String(pending.body["subject"] ?? "")}" (${earlier.at}). Report that message as the one sent; do not send it again.`);
    }
    const response = await callMailService<Record<string, unknown>>(`/api/drafts/${encodeURIComponent(draftId)}/send`, {
      method: "POST",
    });
    if (response.status >= 400) {
      return fail(formatMailServiceError(response));
    }
    if (recipients) {
      if (!sentByTurn.has(turn) && sentByTurn.size >= SENT_TURNS_KEPT) sentByTurn.delete(sentByTurn.keys().next().value!);
      sentByTurn.set(turn, [...(sentByTurn.get(turn) ?? []), { recipients, subject, draftId, at: new Date().toISOString() }]);
    }
    return ok(`Draft ${draftId} sent successfully${draftExtras(response.body)}.${sentCopyNote(response.body)}`, { draft: response.body });
  },
});

/** Characters of a draft's text the approval card shows; the rest is marked as cut. */
const APPROVAL_TEXT_MAX_CHARS = 1_500;

/** A draft as the person approving its send sees it. No times or ids that change: the same mail reads the same. */
export function draftForApproval(draft: Record<string, unknown>): Record<string, unknown> {
  const list = (value: unknown) => Array.isArray(value) ? value.map(String) : [];
  const files = Array.isArray(draft["attachments"]) ? draft["attachments"] as Array<Record<string, unknown>> : [];
  const reply = draft["replyTo"] as Record<string, unknown> | undefined;
  const text = String(draft["textBody"] ?? "");
  return {
    from: String(draft["accountId"] ?? ""),
    to: list(draft["to"]),
    ...(list(draft["cc"]).length > 0 ? { cc: list(draft["cc"]) } : {}),
    ...(list(draft["bcc"]).length > 0 ? { bcc: list(draft["bcc"]) } : {}),
    subject: String(draft["subject"] ?? ""),
    attachments: files.map((file) => `${String(file["filename"])} (${formatBytes(Number(file["size"] ?? 0))})`),
    ...(reply ? { inReplyTo: `${String(reply["mailbox"])}#${String(reply["uid"])}` } : {}),
    text: text.length > APPROVAL_TEXT_MAX_CHARS ? `${text.slice(0, APPROVAL_TEXT_MAX_CHARS)} [… ${text.length - APPROVAL_TEXT_MAX_CHARS} more characters]` : text,
  };
}