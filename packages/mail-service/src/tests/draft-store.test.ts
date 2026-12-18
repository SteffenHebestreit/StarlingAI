import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DraftStore } from "../draft-store.js";

describe("DraftStore", () => {
  it("stores drafts and categories on disk", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-mail-store-"));
    const store = new DraftStore(join(tempDir, "state.json"));

    try {
      const draft = await store.createDraft({
        accountId: "work",
        to: ["team@example.com"],
        cc: [],
        bcc: [],
        subject: "Hello",
        textBody: "Draft body",
      });

      const fetched = await store.getDraft(draft.id);
      expect(fetched?.subject).toBe("Hello");

      await store.categorize([
        {
          accountId: "work",
          mailbox: "INBOX",
          uid: 42,
          category: "finance",
          note: "March invoice",
          updatedAt: new Date().toISOString(),
        },
      ]);

      const category = await store.getCategory({ accountId: "work", mailbox: "INBOX", uid: 42 });
      expect(category?.category).toBe("finance");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
describe("DraftStore: a sent draft's files", () => {
  it("keep their name and size once sent, not their content", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "starlingai-mail-store-"));
    const store = new DraftStore(join(tempDir, "state.json"));
    try {
      const draft = await store.createDraft({
        accountId: "work", to: ["mira@example.test"], cc: [], bcc: [], subject: "AW", textBody: "Anbei.",
        attachments: [{ filename: "a.pdf", contentType: "application/pdf", size: 3, contentBase64: "YWJj" }],
      });
      expect((await store.getDraft(draft.id))?.attachments?.[0]?.contentBase64).toBe("YWJj");
      const sent = await store.markDraftSent(draft.id);
      expect(sent?.attachments).toEqual([{ filename: "a.pdf", contentType: "application/pdf", size: 3 }]);
      // From disk as well: a new store reads the file the first one wrote.
      expect((await new DraftStore(join(tempDir, "state.json")).getDraft(draft.id))?.attachments).toEqual([{ filename: "a.pdf", contentType: "application/pdf", size: 3 }]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
