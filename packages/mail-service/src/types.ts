export interface MailAccountAuthConfig {
  user: string;
  pass: string;
}

export interface MailImapConfig extends MailAccountAuthConfig {
  host: string;
  port: number;
  secure: boolean;
}

export interface MailSmtpConfig extends MailAccountAuthConfig {
  host: string;
  port: number;
  secure: boolean;
  from?: string;
  /**
   * File a copy of each sent mail into the account's Sent folder (default on). Off for a provider
   * that files mail sent over its SMTP server itself (Gmail, Outlook.com), else it lands there twice.
   */
  saveToSent?: boolean;
}

export interface DavCredentials {
  serverUrl: string;
  username: string;
  password: string;
}

export interface MailAccountConfig {
  id: string;
  address: string;
  displayName?: string;
  /** Usernames permitted to use this account. Empty/unset = shared (all users). */
  allowedUsers?: string[];
  /**
   * Set by LiveAccounts, never read from a file: the `isolatedUsers` a SHARED account is
   * withheld from. Ignored for an account with allowedUsers (that list already decides).
   */
  withheldFrom?: string[];
  imap: MailImapConfig;
  smtp: MailSmtpConfig;
  caldav?: DavCredentials;
  carddav?: DavCredentials;
}

export interface CalendarInfo {
  url: string;
  displayName: string;
  description: string;
  color?: string;
  timezone?: string;
}

export interface CalendarEvent {
  uid: string;
  url: string;
  etag: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  description: string;
  location: string;
  status: string;
  attendees: string[];
  rrule?: string;
}

export interface CalendarEventInput {
  uid?: string;
  title: string;
  start: string;
  end: string;
  allDay?: boolean;
  description?: string;
  location?: string;
  status?: string;
  attendees?: string[];
  rrule?: string;
}

export interface AddressBookInfo {
  url: string;
  displayName: string;
  description: string;
}

export interface Contact {
  uid: string;
  url: string;
  etag: string;
  fullName: string;
  firstName?: string;
  lastName?: string;
  emails: string[];
  phones: string[];
  organization?: string;
  title?: string;
  notes?: string;
  birthday?: string;
}

export interface ContactInput {
  uid?: string;
  fullName: string;
  firstName?: string;
  lastName?: string;
  emails?: string[];
  phones?: string[];
  organization?: string;
  title?: string;
  notes?: string;
  birthday?: string;
}

export interface MessageRef {
  accountId: string;
  mailbox: string;
  uid: number;
}

export interface ParsedAttachment {
  /** 1-based position in the message, the number POST /api/messages/attachment takes. */
  index: number;
  filename: string;
  contentType: string;
  size: number;
  /** Shown inside the HTML body (a signature logo, an inline picture), not a file sent with the mail. */
  embedded: boolean;
}

export interface ParsedMailMessage extends MessageRef {
  messageId: string;
  /** RFC 5322 In-Reply-To, when present. Empty string when the sender omitted it. */
  inReplyTo: string;
  /** RFC 5322 References chain, oldest first. The exact, language-independent thread spine. */
  references: string[];
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: string;
  html: string;
  textBody: string;
  attachments: ParsedAttachment[];
}

export interface MailSummary extends MessageRef {
  messageId: string;
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: string;
  attachmentCount: number;
  categories: string[];
  note?: string;
  textPreview: string;
}

/**
 * A file a draft carries. Its content is kept until the draft is sent and dropped then: a sent
 * draft keeps the name and the size, not a second copy of every file it sent.
 */
export interface DraftAttachment {
  filename: string;
  contentType: string;
  /** Bytes, decoded. */
  size: number;
  contentBase64?: string;
}

export interface DraftRecord {
  id: string;
  accountId: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  textBody: string;
  htmlBody?: string;
  /** The message this draft answers. */
  replyTo?: MessageRef;
  /** That message's Message-ID, read when replyTo was set: the reply's In-Reply-To. */
  inReplyTo?: string;
  /** Its thread's References, its own Message-ID last: the reply's References. */
  references?: string[];
  attachments?: DraftAttachment[];
  status: "draft" | "sent";
  createdAt: string;
  updatedAt: string;
  sentAt?: string;
}

export interface CategoryRecord extends MessageRef {
  category: string;
  note?: string;
  updatedAt: string;
}

export interface MailServiceState {
  drafts: Record<string, DraftRecord>;
  categories: Record<string, CategoryRecord>;
}