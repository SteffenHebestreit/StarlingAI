import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * What mail_move and mail_delete tell the agent is what the mail service did.
 *
 * The move named the folder as it had been asked for, and the service finds a folder by its name alone or
 * in another case as well. The delete said "Moved to Trash" for a mail the service had deleted for good,
 * which it does where the account has no trash folder and for a mail that lay in it already.
 */

const items = [
  { accountId: "work", mailbox: "INBOX", uid: 1 },
  { accountId: "work", mailbox: "Trash", uid: 2 },
];

async function answerOf(tool: string, args: Record<string, unknown>, status: number, body: Record<string, unknown>) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })));
  const { getTool } = await import("../tools/registry.js");
  return getTool(tool)!.execute({ items, ...args }, { sessionId: "session-mail", workspacePath: "/workspace" });
}

describe("the answer to a move or a delete", () => {
  beforeAll(async () => {
    await import("../tools/mail.js");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("names the folder the mails lie in now", async () => {
    const moved = await answerOf("mail_move", { destinationMailbox: "invoices" }, 200, {
      count: 2,
      destinationMailbox: "invoices",
      results: items.map((item) => ({ ...item, destinationMailbox: "Work/Invoices" })),
    });
    expect(moved.output).toBe("Moved 2 message(s) to Work/Invoices.");
  });

  it("says which mails went into the trash and which are gone for good", async () => {
    const answer = (inTrash: boolean[], permanent = false) => answerOf("mail_delete", { permanent }, 200, {
      count: 2,
      permanent,
      results: items.map((item, index) => ({ ...item, movedToTrash: inTrash[index] })),
    });
    const forGood = "for good: the account has no trash folder, or they were in it already.";
    expect((await answer([true, true])).output).toBe("Moved to Trash 2 message(s).");
    expect((await answer([true, false])).output).toBe(`Moved to Trash 1 message(s). Deleted 1 message(s) ${forGood}`);
    expect((await answer([false, false])).output).toBe(`Deleted 2 message(s) ${forGood}`);
    // Asked to be for good, it needs no reason.
    expect((await answer([false, false], true)).output).toBe("Deleted 2 message(s).");
  });

  it("names the mails that were not there any more", async () => {
    const [first, second] = items;
    const notThere = "Not there: Trash#2 of work, moved or deleted before or in another mailbox.";
    const moved = await answerOf("mail_move", { destinationMailbox: "Archive" }, 200, { count: 1, results: [{ ...first, destinationMailbox: "Archive" }], missing: [second] });
    expect(moved.output).toBe(`Moved 1 message(s) to Archive. ${notThere}`);
    const deleted = await answerOf("mail_delete", {}, 200, { count: 1, permanent: false, results: [{ ...first, movedToTrash: true }], missing: [second] });
    expect(deleted.output).toBe(`Moved to Trash 1 message(s). ${notThere}`);
  });
});
