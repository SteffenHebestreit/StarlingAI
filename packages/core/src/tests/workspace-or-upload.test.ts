import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import type { ToolContext } from "../tools/registry.js";

// The upload store: under `storage.backend: "s3"` (the compose default) a chat upload is there and
// on no disk. Every path the store is asked for is recorded.
const { uploads, asked } = vi.hoisted(() => ({
  uploads: new Map<string, Uint8Array>(),
  asked: [] as string[],
}));

vi.mock("../storage/object-store.js", async (importActual) => ({
  ...(await importActual<typeof import("../storage/object-store.js")>()),
  getUpload: async (relativePath: string) => {
    asked.push(relativePath);
    return uploads.get(relativePath) ?? null;
  },
}));

async function formPdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([300, 200]);
  pdf.getForm().createTextField("fullName").addToPage(page, { x: 20, y: 150, width: 200, height: 20 });
  return pdf.save();
}

/**
 * A file the person sends in the chat is named to the model by a workspace path
 * ("uploads/<session>/<name>"), but under the object store it lives on no disk. The tools that read
 * a workspace file read the disk first and the upload store after it; a tool that read the disk
 * alone answered "there is no file" for what the person had just sent (session 305ed021,
 * 2026-12-18: pdf_signature_setup with an uploaded signature).
 */
describe("a workspace file, or the chat upload at that path", () => {
  const workspace = mkdtempSync(join(tmpdir(), "sai-workspace-or-upload-"));
  const ctx = { sessionId: "session-upload-read", workspacePath: workspace } as unknown as ToolContext;
  let getTool: typeof import("../tools/registry.js").getTool;
  let readWorkspaceFileOrUpload: typeof import("../tools/workspace-or-upload.js").readWorkspaceFileOrUpload;

  beforeAll(async () => {
    await import("../tools/filesystem.js");
    await import("../tools/pdf-forms.js");
    await import("../tools/spreadsheet.js");
    ({ getTool } = await import("../tools/registry.js"));
    ({ readWorkspaceFileOrUpload } = await import("../tools/workspace-or-upload.js"));
  });

  afterEach(() => {
    uploads.clear();
    asked.length = 0;
  });

  afterAll(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it("is read by read_file, spreadsheet_read and the PDF form tools from the upload store", async () => {
    uploads.set("uploads/chat-1/notes.md", Buffer.from("# Kräuterkontor Moosgrund\nOpening hours: 9-17\n"));
    uploads.set("uploads/chat-1/stock.csv", Buffer.from("item,qty\nThyme,12\nSage,4\n"));
    uploads.set("uploads/chat-1/form.pdf", await formPdf());

    const read = await getTool("read_file")!.execute({ path: "uploads/chat-1/notes.md" }, ctx);
    expect(read.success).toBe(true);
    expect(read.output).toContain("Opening hours: 9-17");

    const sheet = await getTool("spreadsheet_read")!.execute({ path: "uploads/chat-1/stock.csv" }, ctx);
    expect(sheet.success).toBe(true);
    expect(sheet.output).toContain("Thyme");

    const fields = await getTool("list_pdf_form_fields")!.execute({ path: "uploads/chat-1/form.pdf" }, ctx);
    expect(fields.success).toBe(true);
    expect(fields.metadata?.["fieldCount"]).toBe(1);

    const filled = await getTool("pdf_fill")!.execute(
      { input_path: "uploads/chat-1/form.pdf", output_path: "form-filled.pdf", fields: { fullName: "Mira Lindqvist" } },
      ctx,
    );
    expect(filled.success).toBe(true);
    expect(existsSync(join(workspace, "form-filled.pdf"))).toBe(true);
  });

  it("is read from the disk when it is there, and the store is not asked", async () => {
    mkdirSync(join(workspace, "uploads", "chat-2"), { recursive: true });
    writeFileSync(join(workspace, "uploads", "chat-2", "a.txt"), "on disk");
    uploads.set("uploads/chat-2/a.txt", Buffer.from("in the store"));
    const read = await readWorkspaceFileOrUpload("uploads/chat-2/a.txt", workspace);
    expect(read).toMatchObject({ ok: true, relativePath: "uploads/chat-2/a.txt" });
    expect(read.ok && read.bytes.toString()).toBe("on disk");
    expect(asked).toEqual([]);
  });

  it("is not asked of the store for a protected path or one outside the workspace", async () => {
    uploads.set("uploads/chat-3/.env", Buffer.from("SAI_JWT_SECRET=not-for-you"));
    expect(await readWorkspaceFileOrUpload("uploads/chat-3/.env", workspace)).toMatchObject({ ok: false, reason: "protected" });
    expect(await readWorkspaceFileOrUpload("../elsewhere/a.txt", workspace)).toMatchObject({ ok: false, reason: "escapes" });
    expect(asked).toEqual([]);
  });

  it("says what is missing, and what is too large in the store as on the disk", async () => {
    expect(await readWorkspaceFileOrUpload("uploads/chat-4/none.pdf", workspace))
      .toEqual({ ok: false, reason: "missing", relativePath: "uploads/chat-4/none.pdf" });
    uploads.set("uploads/chat-4/big.pdf", Buffer.alloc(10, 1));
    expect(await readWorkspaceFileOrUpload("uploads/chat-4/big.pdf", workspace, { maxBytes: 4 }))
      .toEqual({ ok: false, reason: "too_large", relativePath: "uploads/chat-4/big.pdf", size: 10 });
    const missing = await getTool("read_file")!.execute({ path: "uploads/chat-4/none.md" }, ctx);
    expect(missing.error).toMatch(/^File not found: uploads\/chat-4\/none\.md/);
  });
});
