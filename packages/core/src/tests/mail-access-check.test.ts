/**
 * Emails that give access to an account are withheld from the model (tools/mail-access-check.ts).
 * Every sender, domain and code here is invented.
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const CODE = "482913";
const RESET_LINK = "https://example.org/account/reset?token=Zq8vT2kLmN4pR7sX";

/**
 * The routing-tier model, played by a stand-in that answers as a model would for these fixtures:
 * ACCESS for the code and the reset link, NONE for anything else. It sees only what the check
 * sends it, so a link the check failed to pass on is a NONE. Asked for probabilities, it gives its
 * answer as those of the two letters (or `access`, the probability itself), unless its server
 * sends none.
 */
const model = vi.hoisted(() => ({
  calls: [] as string[],
  active: 0,
  maxActive: 0,
  answer: undefined as undefined | ((user: string, signal?: AbortSignal) => Promise<string>),
  access: undefined as undefined | number,
  sendsProbabilities: true,
  /** For each call, whether it asked for probabilities, and what it was asked. */
  asked: [] as Array<{ letters: boolean; system: string }>,
  /** Its id, a new one for each test: what a model's server cannot do is remembered under it. */
  id: "test/model-0",
}));

vi.mock("../agent/routing-tier-provider.js", () => ({
  routingTierModelId: () => model.id,
  // A new one for every call, as in the gateway.
  resolveRoutingTierProvider: () => ({
    complete: async (messages: Array<{ role: string; content: string }>, _tools: unknown, signal?: AbortSignal, options?: { logprobs?: boolean }) => {
      const user = messages.find((message) => message.role === "user")?.content ?? "";
      const system = messages.find((message) => message.role === "system")?.content ?? "";
      model.calls.push(user);
      model.asked.push({ letters: options?.logprobs === true, system });
      model.active += 1;
      model.maxActive = Math.max(model.maxActive, model.active);
      try {
        const content = model.answer
          ? await model.answer(user, signal)
          : (user.includes("482913") || user.includes("reset?token=") ? "ACCESS" : "NONE");
        if (!options?.logprobs || !model.sendsProbabilities) return { content, tool_calls: [] };
        const access = model.access ?? { ACCESS: 0.98, NONE: 0.02 }[content];
        const top = access === undefined ? [["x", 0.6], ["y", 0.4]] as const : [["A", 1 - access], ["B", access]] as const;
        return { content: "", tool_calls: [], logprobs: [{ token: top[0][0], logprob: 0, topLogprobs: top.map(([token, p]) => ({ token, logprob: Math.log(p) })) }] };
      } finally {
        model.active -= 1;
      }
    },
  }),
}));

vi.mock("../storage/scanner.js", () => ({ scanBytes: vi.fn(async () => ({ clean: true })) }));

interface TestMail {
  accountId: string;
  mailbox: string;
  uid: number;
  messageId: string;
  from: string;
  to: string;
  cc: string;
  date: string;
  subject: string;
  textBody: string;
  html: string;
  attachments: Array<{ index: number; filename: string; contentType: string; size: number; embedded: boolean }>;
}

const codeMail: TestMail = {
  accountId: "work", mailbox: "INBOX", uid: 101, messageId: "<code-101@accounts.example.com>",
  from: "Example Accounts <no-reply@accounts.example.com>", to: "me@example.net", cc: "", date: "2026-11-20T08:00:00.000Z",
  subject: "Your sign-in code",
  textBody: `Use ${CODE} to sign in to Example. The code expires in 10 minutes.`,
  html: "",
  attachments: [],
};
const resetMail: TestMail = {
  accountId: "work", mailbox: "INBOX", uid: 102, messageId: "<reset-102@example.org>",
  from: "Example Support <support@example.org>", to: "me@example.net", cc: "", date: "2026-11-20T09:00:00.000Z",
  subject: "Reset your password",
  textBody: "",
  html: `<p>Someone asked to reset the password of your account.</p><p><a href="${RESET_LINK}">Choose a new password</a></p>`,
  attachments: [{ index: 1, filename: "help.pdf", contentType: "application/pdf", size: 2048, embedded: false }],
};
const receiptMail: TestMail = {
  accountId: "work", mailbox: "INBOX", uid: 103, messageId: "<order-1042@shop.example.com>",
  from: "Lindenhof Shop <orders@shop.example.com>", to: "me@example.net", cc: "", date: "2026-11-21T10:00:00.000Z",
  subject: "Your receipt for order 1042",
  textBody: "Thanks for your order 1042. Total: 23.50 EUR. See your order: https://shop.example.com/orders/1042",
  html: "",
  attachments: [],
};
const alertMail: TestMail = {
  accountId: "work", mailbox: "INBOX", uid: 104, messageId: "<alert-104@example.net>",
  from: "Example Security <security@example.net>", to: "me@example.net", cc: "", date: "2026-11-21T11:00:00.000Z",
  subject: "New sign-in to your account",
  textBody: "We noticed a new sign-in to your Example account from a Windows device on 2026-11-21. If this was you, there is nothing to do.",
  html: "",
  attachments: [],
};

function summary(message: TestMail, textPreview = message.textBody.slice(0, 240)) {
  const { textBody: _body, html: _html, attachments, ...rest } = message;
  return { ...rest, attachmentCount: attachments.length, categories: [], textPreview };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** The mail service: a listing, a read by uid, an attachment. */
function serveMail(messages: Array<TestMail>) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (path === "/api/messages/search") return jsonResponse({ messages: messages.map((message) => summary(message)), counts: [] });
    const message = messages.find((entry) => entry.uid === body["uid"]);
    if (!message) return jsonResponse({ error: "not found" }, 404);
    if (path === "/api/messages/read") return jsonResponse(message);
    if (path === "/api/messages/attachment") {
      return jsonResponse({ accountId: "work", index: 1, filename: "codes.txt", contentType: "text/plain", size: 6, embedded: false, contentBase64: Buffer.from(CODE).toString("base64") });
    }
    return jsonResponse({ error: "unknown route" }, 404);
  }));
}

async function run(toolName: string, args: Record<string, unknown>, workspacePath = "/workspace") {
  const { getTool } = await import("../tools/registry.js");
  return getTool(toolName)!.execute(args, { sessionId: `session-${toolName}`, workspacePath });
}

/** Everything a tool result carries, as one string: what the model reads and what the transcript and audit keep. */
function everything(result: { output: string; error?: string; metadata?: Record<string, unknown> }): string {
  return `${result.output}\n${result.error ?? ""}\n${JSON.stringify(result.metadata ?? {})}`;
}

function expectNothingOf(result: Parameters<typeof everything>[0], message: TestMail): void {
  const carried = everything(result);
  expect(carried).not.toContain(CODE);
  expect(carried).not.toContain("Zq8vT2kLmN4pR7sX");
  expect(carried).not.toContain(message.subject);
  if (message.textBody) expect(carried).not.toContain(message.textBody.slice(0, 30));
}

describe("mail access check", () => {
  beforeAll(async () => {
    await import("../tools/mail.js");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    model.calls = [];
    model.active = 0;
    model.maxActive = 0;
    model.answer = undefined;
    model.access = undefined;
    model.sendsProbabilities = true;
    model.asked = [];
    model.id = `test/model-${Number(model.id.split("-")[1] ?? 0) + 1}`;
  });

  it("goes by which of the two answers is the likelier, not by a word drawn between them", async () => {
    const { screenEmails, ACCESS_CHECK_QUESTION } = await import("../tools/mail-access-check.js");
    const email = { from: "a@example.com", subject: "Invoice 1187", text: "412.50 EUR, due on 10 January." };
    // Its written word says the opposite each time: nobody reads it.
    // The bound is nearer the harmless side: a harmless mail withheld costs less than a secret shown.
    for (const [access, word, verdict] of [[0.39, "ACCESS", "shown"], [0.41, "NONE", "access"]] as const) {
      model.access = access;
      model.answer = async () => word;
      expect(await screenEmails([email])).toEqual([verdict]);
    }
    expect(model.asked).toHaveLength(2);
    expect(model.asked.every(({ letters }) => letters)).toBe(true);
    // "No" comes first (ACCESS_CHECK_QUESTION).
    expect(Object.keys(ACCESS_CHECK_QUESTION.options)).toEqual(["none", "access"]);
    expect(model.asked[0]!.system).toMatch(/\nA: No: [^\n]+\nB: Yes: /);
  });

  it("asks for the word where the server sends no probabilities, and for them again only after a while", async () => {
    const { screenEmails, ACCESS_CHECK_SYSTEM, WORDS_ONLY_MS } = await import("../tools/mail-access-check.js");
    model.sendsProbabilities = false;
    expect(await screenEmails([{ from: "a@example.com", subject: `Your code is ${CODE}`, text: "" }])).toEqual(["access"]);
    expect(await screenEmails([{ from: "a@example.com", subject: "Invoice 1187", text: "" }])).toEqual(["shown"]);
    expect(model.asked.map(({ letters }) => letters)).toEqual([true, false, false]);
    expect(model.asked[1]!.system).toBe(ACCESS_CHECK_SYSTEM);
    // Another model, or the same one an hour later: its server may send them.
    model.sendsProbabilities = true;
    const asksForLetters = async () => {
      await screenEmails([{ from: "a@example.com", subject: "Invoice 1187", text: "" }]);
      return model.asked.at(-1)!.letters;
    };
    expect(await asksForLetters()).toBe(false);
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(Date.now() + WORDS_ONLY_MS + 1_000);
    expect(await asksForLetters()).toBe(true);
    now.mockRestore();
    expect(await asksForLetters()).toBe(false);
    model.id = "test/other-1000";
    expect(await asksForLetters()).toBe(true);
  });

  it("withholds a sign-in code email from a listing and from a read, keeps its envelope, and says why", async () => {
    serveMail([codeMail, receiptMail]);

    const listing = await run("mail_list_unread", { accountIds: "work" });
    expect(listing.success).toBe(true);
    expect(listing.output).toContain("- [work] (subject withheld) from Example Accounts <no-reply@accounts.example.com> (INBOX#101 on 2026-11-20T08:00:00.000Z)");
    expect(listing.output).toContain("Your receipt for order 1042");
    expect(listing.output).toContain("1 email gives access to an account");
    expect(listing.output).toContain("Ask the user to open it in their own mail app.");
    expectNothingOf(listing, codeMail);
    const listed = (listing.metadata?.["messages"] as Array<Record<string, unknown>>)[0]!;
    expect(Object.keys(listed).sort()).toEqual(["accountId", "cc", "date", "from", "mailbox", "messageId", "to", "uid", "withheld"]);
    expect(listed["withheld"]).toBe("access");

    const read = await run("mail_read", { accountId: "work", mailbox: "INBOX", uid: 101 });
    expect(read.success).toBe(true);
    expect(read.output).toContain("Subject: (withheld)");
    expect(read.output).toContain("From: Example Accounts <no-reply@accounts.example.com>");
    expect(read.output).toContain("Date: 2026-11-20T08:00:00.000Z");
    expect(read.output).toContain("This email gives access to an account");
    expectNothingOf(read, codeMail);
  });

  it("withholds a password-reset email whose link is only in its HTML, attachments and all", async () => {
    serveMail([resetMail]);

    const read = await run("mail_read", { accountId: "work", mailbox: "INBOX", uid: 102 });

    // The check read the link's destination, which is what gave the email away.
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]).toContain(`- ${RESET_LINK}`);
    expect(model.calls[0]).toContain("Subject: Reset your password");
    expect(read.output).toContain("Subject: (withheld)");
    expect(read.output).not.toContain("help.pdf");
    expect(read.output).not.toContain("Attachments");
    expectNothingOf(read, resetMail);
    expect((read.metadata?.["message"] as Record<string, unknown>)["html"]).toBeUndefined();
  });

  it("keeps a receipt and a new sign-in alert that carry no code or link to an account", async () => {
    serveMail([receiptMail, alertMail]);

    const receipt = await run("mail_read", { accountId: "work", mailbox: "INBOX", uid: 103 });
    const alert = await run("mail_read", { accountId: "work", mailbox: "INBOX", uid: 104 });

    // Both were checked (each holds digits), and both judged to give no access.
    expect(model.calls).toHaveLength(2);
    expect(receipt.output).toContain("Subject: Your receipt for order 1042");
    expect(receipt.output).toContain("Total: 23.50 EUR");
    expect(alert.output).toContain("Subject: New sign-in to your account");
    expect(alert.output).toContain("If this was you, there is nothing to do.");
    expect(everything(alert)).not.toContain("withheld");
  });

  it("withholds the email when the decision fails, is not one of the two words, or is missing, and never passes on the model's error", async () => {
    serveMail([receiptMail]);
    const answers: Array<() => Promise<string>> = [
      async () => { throw new Error(`upstream echoed: Use ${CODE} to sign in, Total: 23.50 EUR`); },
      async () => "maybe",
      async () => "",
      async () => "ACCESS or NONE",
    ];
    for (const answer of answers) {
      model.answer = answer;
      const read = await run("mail_read", { accountId: "work", mailbox: "INBOX", uid: 103 });
      expect(read.output).toContain("Subject: (withheld)");
      expect(read.output).toContain("This email could not be checked for sign-in codes or links");
      expect(everything(read)).not.toContain("upstream echoed");
      expectNothingOf(read, receiptMail);
    }
  });

  it("judges each read again: no decision is kept", async () => {
    serveMail([alertMail]);
    await run("mail_read", { accountId: "work", mailbox: "INBOX", uid: 104 });
    model.answer = async () => "ACCESS";
    const again = await run("mail_read", { accountId: "work", mailbox: "INBOX", uid: 104 });
    expect(model.calls).toHaveLength(2);
    expect(again.output).toContain("Subject: (withheld)");
  });

  it("does not save an attachment of a withheld email", async () => {
    serveMail([resetMail, receiptMail]);
    const workspace = await mkdtemp(join(tmpdir(), "mail-access-"));
    try {
      const refused = await run("mail_save_attachment", { accountId: "work", mailbox: "INBOX", uid: 102, index: 1 }, workspace);
      expect(refused.success).toBe(false);
      expect(refused.error).toContain("Not saved: the email this attachment belongs to gives access to an account");
      expect(await readdir(workspace, { recursive: true })).toEqual([]);

      const saved = await run("mail_save_attachment", { accountId: "work", mailbox: "INBOX", uid: 103, index: 1 }, workspace);
      expect(saved.success).toBe(true);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("shows every email unchecked when mail.hideAccessSecrets is off", async () => {
    const { getConfig } = await import("../config/loader.js");
    const mail = getConfig().mail;
    mail.hideAccessSecrets = false;
    try {
      serveMail([codeMail, resetMail]);
      const listing = await run("mail_search", { accountIds: "work", query: "" });
      const read = await run("mail_read", { accountId: "work", mailbox: "INBOX", uid: 101 });
      expect(model.calls).toHaveLength(0);
      expect(listing.output).toContain("Your sign-in code");
      expect(listing.output).toContain("Reset your password");
      expect(read.output).toContain(CODE);
    } finally {
      mail.hideAccessSecrets = true;
    }
  });

  describe("what skips the check", () => {
    it("checks a code in the subject alone, and lets a plain note without link, digit or code-like word through unchecked", async () => {
      const note = { ...alertMail, uid: 105, subject: "Lunch tomorrow", textBody: "Sounds good, see you there." };
      const subjectOnly = { ...codeMail, uid: 106, subject: `Your code is ${CODE}`, textBody: "" };
      serveMail([note, subjectOnly]);

      const listing = await run("mail_list_unread", { accountIds: "work" });

      expect(model.calls).toHaveLength(1);
      expect(model.calls[0]).toContain(`Subject: Your code is ${CODE}`);
      expect(listing.output).toContain("Lunch tomorrow");
      expect(listing.output).not.toContain(CODE);
    });

    it("sends anything that could hold a secret to the check", async () => {
      const { mayCarryAccessSecret } = await import("../tools/mail-access-check.js");
      const plain = { from: "a@example.com", subject: "Lunch tomorrow", text: "Sounds good, see you there." };
      expect(mayCarryAccessSecret(plain)).toBe(false);
      expect(mayCarryAccessSecret({ ...plain, subject: "Code 4829" })).toBe(true);
      expect(mayCarryAccessSecret({ ...plain, text: "Your code: 12 34" })).toBe(true);
      expect(mayCarryAccessSecret({ ...plain, text: "Your code: ０１２３" })).toBe(true);
      expect(mayCarryAccessSecret({ ...plain, text: "Sign in at example.org/s/abc" })).toBe(true);
      expect(mayCarryAccessSecret({ ...plain, text: "Sign in: https://example.org/s" })).toBe(true);
      expect(mayCarryAccessSecret({ ...plain, text: "Your code is ZXQW" })).toBe(true);
      expect(mayCarryAccessSecret({ ...plain, text: "Your code is kqz-wbt" })).toBe(true);
      expect(mayCarryAccessSecret({ ...plain, text: "Your password is sunFlowerRiver" })).toBe(true);
      expect(mayCarryAccessSecret({ ...plain, html: '<a href="#">Open</a>' })).toBe(true);
      expect(mayCarryAccessSecret({ ...plain, attachmentNames: ["codes.txt"] })).toBe(true);
    });

    it("reads the start and the end of a long email", async () => {
      const { accessCheckUser } = await import("../tools/mail-access-check.js");
      const user = accessCheckUser({ from: "a@example.com", subject: "Notes", text: `${"filler words ".repeat(2_000)}Your code: ${CODE}` });
      expect(user).toContain(CODE);
      expect(user).toContain("[…]");
      expect(user.length).toBeLessThan(8_400);
    });

    it("stays fast on a body built to make its patterns backtrack", async () => {
      const { accessCheckUser, mayCarryAccessSecret } = await import("../tools/mail-access-check.js");
      const hostile = {
        from: "a@example.com",
        subject: "x",
        text: `${"a".repeat(200_000)} ${"a-".repeat(100_000)} ${"ab".repeat(100_000)}`,
        html: `${'href="'.repeat(30_000)}${"<a ".repeat(60_000)}${"<style>".repeat(20_000)}`,
      };
      const started = Date.now();
      mayCarryAccessSecret({ ...hostile, html: "" });
      accessCheckUser(hostile);
      accessCheckUser({ ...hostile, text: "" });
      expect(Date.now() - started).toBeLessThan(1_500);
    });
  });

  describe("bounds", () => {
    const needsCheck = (n: number) => Array.from({ length: n }, (_, i) => ({ from: "a@example.com", subject: `Notice ${i + 1}`, text: "" }));

    it("withholds an email whose check times out, and frees its slot for the next read", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { screenEmails, CHECK_TIMEOUT_MS } = await import("../tools/mail-access-check.js");

      // This model never answers, and ignores the abort too.
      model.answer = () => new Promise<string>(() => undefined);
      const stuck = screenEmails(needsCheck(1));
      await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);
      expect(await stuck).toEqual(["unchecked"]);

      // Six checks at once are still possible: the stuck call does not hold a slot.
      model.active = 0;
      model.maxActive = 0;
      model.answer = () => new Promise<string>((resolve) => setTimeout(() => resolve("NONE"), 1_000));
      let settled = false;
      const next = screenEmails(needsCheck(6)).then((verdicts) => { settled = true; return verdicts; });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(true);
      expect(await next).toEqual(Array(6).fill("shown"));
      expect(model.maxActive).toBe(6);
    });

    it("does not ask again once its time is up", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { screenEmails, CHECK_TIMEOUT_MS } = await import("../tools/mail-access-check.js");
      model.answer = (_user, signal) => new Promise<string>((_resolve, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted"))));
      const stopped = screenEmails(needsCheck(1));
      await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS + 100);
      expect(await stopped).toEqual(["unchecked"]);
      expect(model.calls).toHaveLength(1);
    });

    it("runs at most six checks at once, and starts a queued check's clock when it runs", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { screenEmails } = await import("../tools/mail-access-check.js");
      // Each answer takes 10 s: the seventh starts at 10 s and answers at 20 s, past 15 s from the start.
      model.answer = () => new Promise<string>((resolve) => setTimeout(() => resolve("NONE"), 10_000));

      const verdicts = screenEmails(needsCheck(7));
      await vi.advanceTimersByTimeAsync(20_000);

      expect(await verdicts).toEqual(Array(7).fill("shown"));
      expect(model.maxActive).toBe(6);
    });

    it("stops checking after six timeouts in a row and withholds the rest of the read", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { screenEmails, CHECK_TIMEOUT_MS } = await import("../tools/mail-access-check.js");
      model.answer = () => new Promise<string>(() => undefined);

      let settled = false;
      const verdicts = screenEmails(needsCheck(14)).then((result) => { settled = true; return result; });
      await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);

      // Not another 15 s round for the next six: the read ended with the sixth timeout.
      expect(settled).toBe(true);
      expect(await verdicts).toEqual(Array(14).fill("unchecked"));
      expect(model.calls.length).toBeLessThan(14);
    });
  });
});
