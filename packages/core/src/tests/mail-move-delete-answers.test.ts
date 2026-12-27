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
    vi.useRealTimers();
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

  it("is waited for longer with every mail, and says that the service may still be at it when it does not come", async () => {
    vi.useFakeTimers();
    let given = 0;
    vi.stubGlobal("fetch", vi.fn((_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      const from = Date.now();
      signal!.addEventListener("abort", () => { given = Date.now() - from; reject(signal!.reason as Error); });
    })));
    const { getTool } = await import("../tools/registry.js");
    const context = { sessionId: "session-mail", workspacePath: "/workspace" };
    const waits = async (tool: string, args: Record<string, unknown>): Promise<string> => {
      const failed = getTool(tool)!.execute(args, context).then((result) => result.error ?? "", (err: Error) => err.message);
      await vi.advanceTimersByTimeAsync(600_000);
      return failed;
    };
    const many = Array.from({ length: 40 }, (_, i) => ({ accountId: "work", mailbox: "INBOX", uid: i + 1 }));

    expect(await waits("mail_list_accounts", {})).toMatch(/^The mail service timed out after \d+ s\.$/);
    const one = given;
    for (const [tool, more] of [["mail_move", { destinationMailbox: "Archive" }], ["mail_delete", {}]] as const) {
      expect(await waits(tool, { items: many, ...more })).toMatch(/timed out after \d+ s\. It may still be working on the messages: look where they are/);
      expect(given).toBe(one + 40_000);
    }
  });

  it("is no success when it breaks off", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({ start: (body) => body.error(new Error("terminated")) }), { status: 200 })));
    const { getTool } = await import("../tools/registry.js");
    await expect(getTool("mail_move")!.execute({ items, destinationMailbox: "Archive" }, { sessionId: "session-mail", workspacePath: "/workspace" })).rejects.toThrow("terminated");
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
