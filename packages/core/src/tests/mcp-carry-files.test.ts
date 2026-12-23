import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Two fake MCP servers: `pdf`, which does not see the workspace (carryFiles), and `plain`, which
// does. Each call is recorded; `answer` decides what the server sends back.
type CallInput = { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
type Answer = { content: Array<Record<string, unknown>>; isError?: boolean };
const { calls, state, store, uploads } = vi.hoisted(() => ({
  calls: [] as Array<{ server: string; input: CallInput; options?: { timeout?: number } }>,
  state: { answer: (_input: CallInput): Answer => ({ content: [] }) },
  store: new Map<string, string>(),
  // The upload store: under `storage.backend: "s3"` an upload is there and not on the disk.
  uploads: new Map<string, Uint8Array>(),
}));

const file = (role: string, type: "string" | "array" = "string") =>
  type === "array" ? { type: "array", items: { type: "string" }, "x-file": role } : { type: "string", "x-file": role };
const TOOLS = [
  { name: "pdf_stamp", inputSchema: { type: "object", properties: { input_path: file("input"), output_path: file("output"), text: { type: "string" }, overwrite: { type: "boolean" } } } },
  { name: "pdf_merge", inputSchema: { type: "object", properties: { input_paths: file("input", "array"), output_path: file("output") } } },
  { name: "pdf_split", inputSchema: { type: "object", properties: { input_path: file("input"), output_dir: file("output-dir"), overwrite: { type: "boolean" } } } },
  { name: "pdf_sign", inputSchema: { type: "object", properties: { input_path: file("input"), output_path: file("output") } } },
  { name: "pdf_make_certificate", inputSchema: { type: "object", properties: { output_path: file("output") } } },
];

vi.mock("../mcp/client.js", () => ({
  connectMcpServer: vi.fn(async (serverName: string) => ({
    serverName,
    client: {
      callTool: vi.fn(async (input: CallInput, _schema?: unknown, options?: { timeout?: number }) => {
        calls.push({ server: serverName, input, options });
        return state.answer(input);
      }),
    },
    tools: TOOLS.map((tool) => ({ ...tool, description: tool.name })),
    disconnect: vi.fn(async () => {}),
  })),
  cleanupConfiguredDockerMcpContainers: vi.fn(async () => {}),
}));

vi.mock("../storage/object-store.js", async (importActual) => ({
  ...(await importActual<typeof import("../storage/object-store.js")>()),
  getUpload: async (relativePath: string) => uploads.get(relativePath) ?? null,
}));

vi.mock("../credentials/store.js", () => ({
  getCredential: (name: string) => store.get(name),
  setCredential: (name: string, value: string) => { store.set(name, value); },
  deleteCredential: (name: string) => { store.delete(name); },
}));

const PDF = Buffer.from("%PDF-1.7\n% a stand-in for a document\n%%EOF\n");
const resource = (path: string, bytes: Buffer, mimeType = "application/pdf") =>
  ({ type: "resource", resource: { uri: `workspace:${path}`, mimeType, blob: bytes.toString("base64") } });
const text = (value: string) => ({ type: "text", text: value });

/**
 * The PDF service runs in its own container and sees no workspace. Its tools name files in their
 * arguments; the bridge sends those files with the call and writes the files the answer brings
 * back, under generated/ as every write is, and only where the call said.
 */
describe("a bridged MCP server that does not see the workspace gets its files carried", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sai-mcp-carry-"));
  const workspace = join(tempDir, "workspace");
  const ctx = { sessionId: "session-mcp-carry", workspacePath: workspace };
  let getTool: typeof import("../tools/registry.js").getTool;
  let shutdown: () => Promise<void>;
  let writePath: (path: string) => string;

  beforeAll(async () => {
    mkdirSync(join(workspace, "uploads"), { recursive: true });
    writeFileSync(join(workspace, "uploads", "offer.pdf"), PDF);
    writeFileSync(join(workspace, "uploads", "terms.pdf"), Buffer.concat([PDF, Buffer.from("terms")]));
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      mcp: {
        servers: {
          pdf: {
            transport: "stdio", command: "echo", args: [], autoStart: true,
            carryFiles: { maxBytes: 4096 },
            callTimeoutMs: 300000,
            personalMeta: { "starlingai/signing": { credential: "pdf-signing", tools: ["pdf_sign"] } },
            excludeTools: ["pdf_make_certificate"],
          },
          plain: { transport: "stdio", command: "echo", args: [], autoStart: true },
        },
      },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    const registry = await import("../mcp/registry.js");
    ({ getTool } = await import("../tools/registry.js"));
    const { resolveWorkspaceWritePath } = await import("../tools/workspace-path.js");
    writePath = (path) => resolveWorkspaceWritePath(path, workspace).relativePath;
    shutdown = registry.shutdownMcpServers;
    await registry.syncMcpServers();
  });

  afterEach(() => {
    calls.length = 0;
    store.clear();
    uploads.clear();
    state.answer = () => ({ content: [] });
  });

  afterAll(async () => {
    await shutdown();
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("sends the input, sets the output to the path it will have, and saves the file that comes back", async () => {
    const out = writePath("offer-stamped.pdf");
    expect(out).not.toBe("offer-stamped.pdf"); // writes are rooted under generated/
    const stamped = Buffer.concat([PDF, Buffer.from("stamped")]);
    state.answer = (input) => ({ content: [text(`Stamped 1 page. Saved to ${String(input.arguments?.["output_path"])}.`), resource(out, stamped)] });

    const r = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/offer.pdf", output_path: "offer-stamped.pdf", text: "ENTWURF" }, ctx);

    expect(r.success).toBe(true);
    const [call] = calls;
    expect(call!.input.arguments).toEqual({ input_path: "uploads/offer.pdf", output_path: out, text: "ENTWURF" });
    expect(call!.input._meta?.["starlingai/files"]).toEqual({ "uploads/offer.pdf": PDF.toString("base64") });
    expect(call!.options).toEqual({ timeout: 300000 });
    expect(readFileSync(join(workspace, out))).toEqual(stamped);
    expect(r.output).toBe(`Stamped 1 page. Saved to ${out}.`);
    expect(r.metadata?.["artifacts"]).toEqual([{ outputPath: out, filename: "offer-stamped.pdf", bytes: stamped.byteLength, contentType: "application/pdf", previewMode: "pdf" }]);
  });

  it("sends each file of a list once and names a kept file the answer does not name", async () => {
    const out = writePath("bundle.pdf");
    state.answer = () => ({ content: [text("Merged 3 files."), resource(out, PDF)] });

    const r = await getTool("mcp__pdf__pdf_merge")!.execute({ input_paths: ["uploads/offer.pdf", "uploads/terms.pdf", "uploads/offer.pdf"], output_path: "bundle.pdf" }, ctx);

    expect(r.success).toBe(true);
    expect(calls[0]!.input.arguments?.["input_paths"]).toEqual(["uploads/offer.pdf", "uploads/terms.pdf", "uploads/offer.pdf"]);
    expect(Object.keys(calls[0]!.input._meta?.["starlingai/files"] as object)).toEqual(["uploads/offer.pdf", "uploads/terms.pdf"]);
    expect(r.output).toBe(`Merged 3 files.\nSaved ${out}.`);
  });

  it("refuses before the call an input that is not there, an output that exists, and inputs over the size cap", async () => {
    const missing = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/nothing.pdf", output_path: "x.pdf" }, ctx);
    expect(missing).toMatchObject({ success: false, rejectedBeforeEffect: true });
    expect(missing.error).toContain("there is no file uploads/nothing.pdf in the workspace");

    const taken = writePath("taken.pdf");
    mkdirSync(join(workspace, taken, ".."), { recursive: true });
    writeFileSync(join(workspace, taken), PDF);
    const exists = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/offer.pdf", output_path: "taken.pdf" }, ctx);
    expect(exists.success).toBe(false);
    expect(exists.error).toContain(`Refusing to overwrite existing file: ${taken}`);

    writeFileSync(join(workspace, "uploads", "large.pdf"), Buffer.alloc(5000, 1));
    const large = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/large.pdf", output_path: "large-out.pdf" }, ctx);
    expect(large.error).toBe("The files of this call are larger than 4 KB together.");

    const outside = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "../outside.pdf", output_path: "y.pdf" }, ctx);
    expect(outside.success).toBe(false);
    expect(calls).toEqual([]);
  });

  it("reads an upload from the upload store when it is not on the disk, the size cap counting it too", async () => {
    const stored = Buffer.concat([PDF, Buffer.from("only in the store")]);
    uploads.set("uploads/session-mcp-carry/1797000000000-form.pdf", new Uint8Array(stored));
    const out = writePath("form-stamped.pdf");
    state.answer = () => ({ content: [text("Stamped 1 page."), resource(out, PDF)] });

    const r = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/session-mcp-carry/1797000000000-form.pdf", output_path: "form-stamped.pdf", text: "KOPIE" }, ctx);

    expect(r.success).toBe(true);
    expect(calls[0]!.input._meta?.["starlingai/files"]).toEqual({ "uploads/session-mcp-carry/1797000000000-form.pdf": stored.toString("base64") });

    uploads.set("uploads/session-mcp-carry/1797000000001-big.pdf", new Uint8Array(5000));
    const large = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/session-mcp-carry/1797000000001-big.pdf", output_path: "big-out.pdf" }, ctx);
    expect(large.error).toBe("The files of this call are larger than 4 KB together.");
    expect(calls).toHaveLength(1);
  });

  it("does not send protected workspace data, on the disk or behind a link", async () => {
    writeFileSync(join(workspace, ".env"), "SAI_SECRET=do-not-send\n");
    const secret = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: ".env", output_path: "env.pdf" }, ctx);
    expect(secret).toMatchObject({ success: false, rejectedBeforeEffect: true });
    expect(secret.error).toBe("input_path: .env is protected workspace data.");

    // Links to directories: Windows makes those (junctions) for every user, so this runs there too.
    const linkInUploads = (name: string, target: string) => {
      mkdirSync(join(workspace, target), { recursive: true });
      writeFileSync(join(workspace, target, "plan.pdf"), PDF);
      symlinkSync(join(workspace, target), join(workspace, "uploads", name), "junction");
    };
    linkInUploads("papers", "uploads/.starlingai");
    const alias = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/papers/plan.pdf", output_path: "alias.pdf" }, ctx);
    expect(alias.error).toBe("input_path: uploads/papers/plan.pdf is protected workspace data.");
    // A link that leaves uploads/ is refused before that, wherever it leads.
    linkInUploads("elsewhere", "agents");
    const outside = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/elsewhere/plan.pdf", output_path: "outside.pdf" }, ctx);
    expect(outside).toMatchObject({ success: false, error: "Path escapes workspace boundary" });
    expect(calls).toEqual([]);
  });

  it("replaces an existing output when the call says overwrite", async () => {
    const out = writePath("again.pdf");
    mkdirSync(join(workspace, out, ".."), { recursive: true });
    writeFileSync(join(workspace, out), Buffer.from("old"));
    state.answer = () => ({ content: [text(`Saved to ${out}.`), resource(out, PDF)] });

    const r = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/offer.pdf", output_path: "again.pdf", overwrite: true }, ctx);

    expect(r.success).toBe(true);
    expect(readFileSync(join(workspace, out))).toEqual(PDF);
  });

  it("saves nothing when the answer holds a file the call did not ask for", async () => {
    const out = writePath("asked.pdf");
    const other = writePath("elsewhere.pdf");
    state.answer = () => ({ content: [text("done"), resource(out, PDF), resource(other, PDF)] });

    const r = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/offer.pdf", output_path: "asked.pdf" }, ctx);

    expect(r.success).toBe(false);
    expect(r.error).toContain(`which the call did not ask for. Nothing was saved.`);
    expect(existsSync(join(workspace, out))).toBe(false);
    expect(existsSync(join(workspace, other))).toBe(false);
  });

  it("keeps the parts written into an output folder, and none when one of them exists", async () => {
    const dir = writePath("parts");
    state.answer = () => ({ content: [text("Split into 2 files."), resource(`${dir}/offer-p1.pdf`, PDF), resource(`${dir}/offer-p2.pdf`, PDF)] });

    const first = await getTool("mcp__pdf__pdf_split")!.execute({ input_path: "uploads/offer.pdf", output_dir: "parts" }, ctx);
    expect(first.success).toBe(true);
    expect(calls[0]!.input.arguments?.["output_dir"]).toBe(dir);
    expect((first.metadata?.["artifacts"] as unknown[]).length).toBe(2);

    writeFileSync(join(workspace, dir, "offer-p1.pdf"), Buffer.from("changed by hand"));
    rmSync(join(workspace, dir, "offer-p2.pdf"));
    const second = await getTool("mcp__pdf__pdf_split")!.execute({ input_path: "uploads/offer.pdf", output_dir: "parts" }, ctx);
    expect(second.success).toBe(false);
    expect(second.error).toContain("Nothing was saved.");
    expect(existsSync(join(workspace, dir, "offer-p2.pdf"))).toBe(false);
    expect(readFileSync(join(workspace, dir, "offer-p1.pdf"), "utf8")).toBe("changed by hand");
  });

  it("reports a call the server says failed as a failure, with its reason", async () => {
    state.answer = () => ({ isError: true, content: [text("no text 'Unterschrift' on page 2")] });

    const r = await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/offer.pdf", output_path: "failed.pdf" }, ctx);

    expect(r.success).toBe(false);
    expect(r.error).toBe("no text 'Unterschrift' on page 2");
  });

  it("sends the caller's signing profile to the tools listed for it, and only when one is stored", async () => {
    const out = writePath("signed.pdf");
    state.answer = () => ({ content: [text(`Saved to ${out}.`), resource(out, PDF)] });

    await getTool("mcp__pdf__pdf_sign")!.execute({ input_path: "uploads/offer.pdf", output_path: "signed.pdf" }, ctx);
    expect(calls[0]!.input._meta).not.toHaveProperty("starlingai/signing");

    store.set("pdf-signing", JSON.stringify({ p12: "cDEy", password: "pw" }));
    rmSync(join(workspace, out));
    await getTool("mcp__pdf__pdf_sign")!.execute({ input_path: "uploads/offer.pdf", output_path: "signed.pdf" }, ctx);
    expect(calls[1]!.input._meta?.["starlingai/signing"]).toEqual({ p12: "cDEy", password: "pw" });

    await getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/offer.pdf", output_path: "unsigned.pdf" }, ctx);
    expect(calls[2]!.input._meta).not.toHaveProperty("starlingai/signing");
  });

  it("sends the caller's time zone with the files, when their browser reported a real one", async () => {
    const { runWithRequestContext } = await import("../runtime/request-context.js");
    state.answer = () => ({ isError: true, content: [text("stop here")] });
    const stampIn = (userTimeZone?: string) => runWithRequestContext({ userTimeZone }, () =>
      getTool("mcp__pdf__pdf_stamp")!.execute({ input_path: "uploads/offer.pdf", output_path: "zone.pdf", text: "{date}" }, ctx));

    await stampIn("Europe/Berlin");
    await stampIn("Mars/Olympus_Mons");
    await stampIn(undefined);

    expect(calls.map((call) => call.input._meta?.["starlingai/time_zone"])).toEqual(["Europe/Berlin", undefined, undefined]);
  });

  it("does not bridge a tool the config excludes", () => {
    expect(getTool("mcp__pdf__pdf_make_certificate")).toBeUndefined();
    expect(getTool("mcp__plain__pdf_make_certificate")).toBeDefined();
  });

  it("leaves a server that sees the workspace as it was: arguments as given, no files, no timeout", async () => {
    state.answer = () => ({ content: [text("ok")] });

    const r = await getTool("mcp__plain__pdf_stamp")!.execute({ input_path: "uploads/offer.pdf", output_path: "plain.pdf" }, ctx);

    expect(r).toMatchObject({ success: true, output: "ok" });
    expect(calls[0]!.input.arguments).toEqual({ input_path: "uploads/offer.pdf", output_path: "plain.pdf" });
    expect(calls[0]!.input._meta).toBeUndefined();
    expect(calls[0]!.options).toBeUndefined();
  });
});
