# Mail Service Design

## Goals

- Provide a headless mail service for agents.
- Support multiple mail addresses/accounts from the start.
- Separate mailbox access from approval policy.
- Allow agents to read, search, summarize, categorize, draft, and send mail.
- Require explicit approval for every draft send.

## Architecture

The mail stack has three layers:

1. Standalone mail library
   - IMAP mailbox discovery and search
   - message parsing and normalization
   - SMTP draft send
   - file-backed state for drafts and categories

2. Headless mail service container
   - REST API over the standalone library
   - multi-account routing
   - optional bearer token auth
   - no UI and no approval UX

3. StarlingAI tool layer
   - calls the mail service over HTTP
   - exposes agent-safe tools
   - enforces per-call approval on send via tool tiers
   - streams tool results to the UI for on-the-fly visualization

Approval is enforced in StarlingAI, not delegated to the mail service. The service is a capability backend; the gateway decides whether a send is allowed.

## Multi-Account Model

Every configured mailbox account has a stable `accountId`.

Read operations:

- may target one `accountId`
- may target multiple `accountIds`
- default to all configured accounts when omitted

Write operations:

- always require exactly one `accountId`
- drafts belong to one account
- sending uses the SMTP identity of the draft's account
- a sent mail is filed into the account's Sent folder over IMAP, because SMTP only delivers. Set `smtp.saveToSent` to `false` for a provider that files mail sent over its SMTP server itself (Gmail, Outlook.com), or the mail lands there twice

Message identity is mailbox-scoped. A message reference is the triple:

- `accountId`
- `mailbox`
- `uid`

Categories are local service metadata and are keyed by that triple.

## Account Config

The service reads a config file with multiple accounts.

Example shape:

```json
{
  "accounts": [
    {
      "id": "personal",
      "address": "me@example.com",
      "displayName": "Personal",
      "imap": {
        "host": "imap.example.com",
        "port": 993,
        "secure": true,
        "user": "$MAIL_PERSONAL_USER",
        "pass": "$MAIL_PERSONAL_PASS"
      },
      "smtp": {
        "host": "smtp.example.com",
        "port": 587,
        "secure": false,
        "user": "$MAIL_PERSONAL_USER",
        "pass": "$MAIL_PERSONAL_PASS",
        "from": "Me <me@example.com>"
      }
    }
  ]
}
```

## REST API

### `GET /health`

Returns service health and configured account count.

### `GET /api/accounts`

Lists configured accounts:

- `id`
- `address`
- `displayName`

### `GET /api/accounts/:accountId/mailboxes`

Lists available mailboxes for one account.

### `POST /api/messages/search`

Body:

```json
{
  "accountIds": ["work", "personal"],
  "mailboxes": ["INBOX"],
  "query": "is:unread from:billing@example.com",
  "limit": 50,
  "withCounts": true
}
```

Returns normalized message summaries across one or many accounts. An account is named by its id or its address; an unknown one answers 404 with the ids the caller may use, one the caller may not use answers 403. With `"withCounts": true` the answer is `{ "messages": [...], "counts": [...] }`, one count per mailbox searched: `matched` (messages the query matched, of which the listing holds the newest `limit`) and `exists` (messages the mailbox holds). Without it the answer is the bare list.

Each summary includes:

- `accountId`
- `mailbox`
- `uid`
- `messageId`
- `from`
- `to`
- `cc`
- `subject`
- `date`
- `attachmentCount`
- `categories`
- `textPreview`

### `POST /api/messages/read`

Body:

```json
{
  "accountId": "work",
  "mailbox": "INBOX",
  "uid": 12345
}
```

Returns a full normalized message record, including body and attachment metadata. Each attachment carries `index` (1-based, the number the attachment endpoint takes), `filename`, `contentType`, `size`, and `embedded` (shown inside the HTML body, such as a signature logo).

### `POST /api/messages/attachment`

Body:

```json
{
  "accountId": "work",
  "mailbox": "INBOX",
  "uid": 12345,
  "index": 1
}
```

Returns one attachment: `accountId`, `index`, `filename`, `contentType`, `size`, `embedded`, and `contentBase64`. 404 when the message has no attachment at that index, 413 above 25 MB. The service does not scan it; the gateway tool that saves it into a workspace does.

### `POST /api/messages/categorize`

Body:

```json
{
  "items": [
    {
      "accountId": "work",
      "mailbox": "INBOX",
      "uid": 12345,
      "category": "finance",
      "note": "Invoice for March"
    }
  ]
}
```

Persists local category metadata.

### `POST /api/drafts`

Creates a draft.

Body:

```json
{
  "accountId": "work",
  "to": ["team@example.com"],
  "cc": [],
  "bcc": [],
  "subject": "Draft subject",
  "textBody": "Plain text body",
  "htmlBody": "<p>Optional HTML</p>",
  "replyTo": {
    "accountId": "work",
    "mailbox": "INBOX",
    "uid": 12345
  },
  "attachments": [
    { "filename": "agreement-signed.pdf", "contentType": "application/pdf", "contentBase64": "JVBERi0xLjcK..." }
  ]
}
```

Returns the stored draft. Its `attachments` list each file's `filename`, `contentType` and decoded `size`; no answer ever carries a file's content.

- `replyTo`: the message the draft answers. The service reads that message's `Message-ID` and `References` when the draft is saved and sends the reply with `In-Reply-To` and `References`, so the recipient's client threads it. A `replyTo` naming a message that is not there is refused with 404.
- `attachments`: at most 10 files, 15 MB together (decoded); more is refused with 413. `filename` is a name, not a path. The content is kept until the draft is sent and dropped then; a sent draft keeps the names and sizes.
- A request that fails the schema is answered 400 with the field and the reason.

### `GET /api/drafts/:draftId`

Returns one stored draft, its files without their content.

### `PATCH /api/drafts/:draftId`

Updates draft fields. An `attachments` list replaces the draft's files (`[]` removes them); a `replyTo` is looked up again.

### `POST /api/drafts/:draftId/send`

Sends the draft via the configured SMTP account, with its files and, for a reply, its thread headers. The message is built once: the copy filed into the account's Sent folder (marked read, Bcc line kept) is the mail the recipients got. The answer is the sent draft plus `sentCopy`: `{ "saved": true, "mailbox": "Sent" }`, or `{ "saved": false, "reason": "..." }` when the account has no Sent folder, `saveToSent` is off or the IMAP append failed. A copy that fails never fails the send: the mail is out, and a send answered as failed would be sent again.

This endpoint itself does not provide user approval UX. StarlingAI must only call it from a tool that always requires per-call approval.

## Agent Tools

The core gateway should expose these tools:

- `mail_list_accounts`
- `mail_list_mailboxes`
- `mail_search`
- `mail_read`
- `mail_list_unread`
- `mail_save_attachment` (virus-scans the file, fail-closed, before it lands in the workspace)
- `mail_prepare_draft` (`attachments`: workspace paths or chat uploads, read as the file tools read them; `replyTo`: the answered message's mailbox and uid)
- `mail_update_draft`
- `mail_get_draft`
- `mail_categorize`
- `mail_send_draft`

Tool tier policy:

- read tools: Tier 0
- draft create/update/categorize, `mail_save_attachment`: Tier 1
- `mail_send_draft`: Tier 3 with mandatory per-call approval. The approval card shows the mail, not only its draft id: sender account, recipients, subject, attached files, the message it answers and its text (the tool's `approvalView`). The consent check under `--auto` reads the same.

## Mail Agent

Add a dedicated `mail_agent` sub-agent with these responsibilities:

- triage inboxes across multiple accounts
- summarize important unread messages
- prepare replies and outbound drafts
- categorize messages for follow-up
- never send without explicit approval

Allowed tools:

- `mail_list_accounts`
- `mail_list_mailboxes`
- `mail_search`
- `mail_read`
- `mail_list_unread`
- `mail_save_attachment`
- `extract_file_content`
- `mail_prepare_draft`
- `mail_update_draft`
- `mail_get_draft`
- `mail_categorize`
- `mail_send_draft`
- `read_shared_facts`
- `share_finding`

## Runtime Notes

- Service state is stored under `/data` in the container.
- Account credentials come from env-expanded values in the mounted config file.
- UI visualization stays in the gateway/web app by rendering tool output, approval prompts, and draft previews dynamically.