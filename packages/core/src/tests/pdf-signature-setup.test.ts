import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The credential store in memory, and the PDF service's connection as a fake that answers
// pdf_make_certificate with `certificate` (or with `failure`).
type CallInput = { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
const { calls, state, store, uploads } = vi.hoisted(() => ({
  calls: [] as CallInput[],
  state: { connected: true, failure: undefined as string | undefined },
  store: new Map<string, string>(),
  // The upload store: under `storage.backend: "s3"` a chat upload is there and on no disk.
  uploads: new Map<string, Uint8Array>(),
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

const CERTIFICATE = Buffer.from("a certificate the service made").toString("base64");
vi.mock("../mcp/registry.js", () => ({
  getMcpConnections: () => new Map(state.connected ? [["pdf", {
    serverName: "pdf",
    client: {
      callTool: async (input: CallInput) => {
        calls.push(input);
        if (state.failure) return { isError: true, content: [{ type: "text", text: state.failure }] };
        return { content: [
          { type: "text", text: "Made a certificate. Saved to signature.p12." },
          { type: "resource", resource: { uri: "workspace:signature.p12", mimeType: "application/x-pkcs12", blob: CERTIFICATE } },
        ] };
      },
    },
    tools: [],
    disconnect: async () => {},
  }]] : []),
}));

// A throwaway self-signed certificate for an invented signer (EC P-256), password "fixture-password".
const FIXTURE_P12 =
  "MIID+wIBAzCCA7EGCSqGSIb3DQEHAaCCA6IEggOeMIIDmjCCAioGCSqGSIb3DQEHBqCCAhswggIXAgEAMIICEAYJKoZIhvcNAQcB" +
  "MF8GCSqGSIb3DQEFDTBSMDEGCSqGSIb3DQEFDDAkBBBh4TfFMpU5NNBeLmUsecqKAgJOIDAMBggqhkiG9w0CCQUAMB0GCWCGSAFl" +
  "AwQBKgQQ7InuiFvw3ZpejyBPV02C5oCCAaB2jldGc1sW1MbR1/Ic+HDnUnDeXZP1fQRFAFWxvjtQYzDFQP3IoI91Y055XS/6iq0L" +
  "cC3Ej3kY7eSISiL/5GTYxscsie/IFpLlKUyF3U0WzI6iqMb8foJq7W6dbtBA5POktewwcZgzYx+QtbPiqtJXOh15J9XyJufwDBUS" +
  "iYJ+8QZW+UVaBdo+BQvibKWEMNKFAhWi9Q0kcBSnQi0b37Rl08rZITuAs9oVIvqoSNW0ZIyZ58Z4bCCBxqVg96oTLjUv7FXfETJ7" +
  "8S+ZcJ/pxce5v0UnVxocXwEKXmzxCWlMXHuusDHEK/X+siMaCOamoDVT2RLXLzkBcot1+zL4LYidII/2S27VS4x0wT7l50n9/wfO" +
  "PFoZm7qnJzKLPTsbVziDBmnbYnF9KGc1xbv93+alM3O4ybm+5Gkii+9/IGJ35J/2D1jfKNXUViDOW0q7/QEfHHRCfyHFJU/0X+1f" +
  "rTlrKdYV34U0Vpb1b1Oi2QISVUateOuwG6UA0cYF4pUkrLfVGae88/CQomzqIgB3TiIcS94PjeHMdWH1Sv9v9YWWvzCCAWgGCSqG" +
  "SIb3DQEHAaCCAVkEggFVMIIBUTCCAU0GCyqGSIb3DQEMCgECoIH3MIH0MF8GCSqGSIb3DQEFDTBSMDEGCSqGSIb3DQEFDDAkBBDv" +
  "bWKDa1HzNibRNXghWX5XAgJOIDAMBggqhkiG9w0CCQUAMB0GCWCGSAFlAwQBKgQQEzemI337FtYrST+HN09NUgSBkM72VIwHYqi1" +
  "RQnkjVI0nQ2V4KFaHeNWJ1as/vHNralA4HTwXEKE5W55sST97rAlr9EK69jFJmuh3oZy8CKNP4By+G7yEPMAW9TFkwa8Qu9a/YEx" +
  "LcbW1YwB9EaDQOilC70KrMFsqn/eLSY95vD6sehzZjjHxWSdn5U5ridoe2iuRFoSg2s/aYFUCv/xH0JC6DFEMB0GCSqGSIb3DQEJ" +
  "FDEQHg4AZgBpAHgAdAB1AHIAZTAjBgkqhkiG9w0BCRUxFgQUJzDfv66d2UEKiY1o4MvzYP/rHUMwQTAxMA0GCWCGSAFlAwQCAQUA" +
  "BCAKXeUJA9fdQKZ8YuMXA8h7do+9slMxv4nySP8XaLs00AQIbNhIF3fN0QECAggA";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("a signature")]);

/**
 * The person's own signature for the PDF service's pdf_sign: a certificate kept encrypted in the
 * credential store (made by the service, or the person's own .p12), and a picture of the
 * handwritten signature. Neither the certificate nor its password is ever written to the
 * workspace or shown.
 */
describe("pdf_signature_setup keeps the caller's own signing profile in the credential store", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "sai-pdf-signature-"));
  const workspace = join(tempDir, "workspace");
  const ctx = { sessionId: "session-pdf-signature", workspacePath: workspace };
  let run: (args: Record<string, unknown>) => Promise<{ success: boolean; output: string; error?: string }>;
  const profile = () => JSON.parse(store.get("pdf-signing") ?? "null") as Record<string, string> | null;

  beforeAll(async () => {
    mkdirSync(join(workspace, "uploads"), { recursive: true });
    writeFileSync(join(workspace, "uploads", "mine.p12"), Buffer.from(FIXTURE_P12, "base64"));
    writeFileSync(join(workspace, "uploads", "signature.png"), PNG);
    writeFileSync(join(workspace, "uploads", "signature.gif"), Buffer.from("GIF89a nope"));
    const configPath = join(tempDir, "starlingai.json");
    writeFileSync(configPath, JSON.stringify({
      mcp: { servers: { pdf: {
        transport: "http", url: "http://pdf-mcp:8096/mcp", autoStart: false,
        personalMeta: { "starlingai/signing": { credential: "pdf-signing", tools: ["pdf_sign"] } },
      } } },
    }), "utf8");
    process.env["SAI_CONFIG_PATH"] = configPath;
    vi.resetModules();
    await import("../tools/pdf-signature.js");
    const { getTool } = await import("../tools/registry.js");
    run = (args) => getTool("pdf_signature_setup")!.execute(args, ctx);
  });

  afterEach(() => {
    calls.length = 0;
    store.clear();
    uploads.clear();
    state.connected = true;
    state.failure = undefined;
  });

  afterAll(() => {
    delete process.env["SAI_CONFIG_PATH"];
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("makes a certificate through the service and stores it with a password nobody sees", async () => {
    const r = await run({ action: "create", name: "Mira Lindqvist", picture_path: "uploads/signature.png" });

    expect(r.success).toBe(true);
    const [call] = calls;
    expect(call!.name).toBe("pdf_make_certificate");
    expect(call!._meta).toEqual({ "starlingai/files": {} });
    expect(call!.arguments).toMatchObject({ name: "Mira Lindqvist", output_path: "signature.p12" });
    const stored = profile()!;
    expect(stored).toMatchObject({ p12: CERTIFICATE, name: "Mira Lindqvist", source: "created", image: PNG.toString("base64") });
    expect(stored["password"]).toBe(call!.arguments?.["password"]);
    expect(stored["password"]!.length).toBeGreaterThanOrEqual(24);
    expect(r.output).not.toContain(stored["password"]!);
    expect(r.output).not.toContain(CERTIFICATE);
    expect(r.output).toContain("a certificate for Mira Lindqvist, made here on");
    expect(r.output).toContain("not verified by a certification authority");
  });

  it("reports what is set up, without the certificate or its password", async () => {
    expect((await run({ action: "status" })).output).toBe("No signature is set up yet. 'create' makes one; 'import' takes an existing .p12 file.");
    await run({ action: "create", name: "Mira Lindqvist" });
    const status = await run({ action: "status" });
    expect(status.output).toMatch(/^A signature is set up: a certificate for Mira Lindqvist, made here on \d{4}-\d{2}-\d{2}, without a picture/);
    expect(status.output).not.toContain(profile()!["password"]!);
  });

  it("asks before it changes the signature, and not to look whether there is one", async () => {
    // In session 2cb4f4db the look itself waited five minutes for a yes, before anything was signed.
    const { executeTool } = await import("../tools/registry.js");
    const asked: unknown[] = [];
    const call = (args: Record<string, unknown>, extra: Record<string, unknown> = {}) => executeTool("pdf_signature_setup", args, {
      ...ctx, approvalCallback: async (_tool: string, shown: Record<string, unknown>) => { asked.push(shown["action"]); return false; }, ...extra,
    });
    expect(await call({ action: "status" })).toMatchObject({ success: true, output: expect.stringMatching(/no signature/i) as string });
    expect(asked).toEqual([]);

    for (const action of ["create", "import", "picture", "remove", "STATUS", " status", undefined, ["status"]]) {
      expect((await call({ action })).success, String(action)).toBe(false);
    }
    expect(asked).toEqual(["create", "import", "picture", "remove", "STATUS", " status", undefined, ["status"]]);

    // A scene that names the tool as a step for a person is asked about the look too.
    expect((await call({ action: "status" }, { humanInLoopSteps: ["pdf_signature_setup"] })).success).toBe(false);
    expect(asked).toHaveLength(9);
  });

  it("imports the person's own .p12 only with the password that opens it", async () => {
    const wrong = await run({ action: "import", p12_path: "uploads/mine.p12", password: "not-it" });
    expect(wrong).toMatchObject({ success: false, error: "The password does not open this certificate file." });
    expect(profile()).toBeNull();

    const notOne = await run({ action: "import", p12_path: "uploads/signature.png", password: "fixture-password" });
    expect(notOne.success).toBe(false);
    expect(notOne.error).toMatch(/^This is not a certificate file that can be used for signing/);

    const right = await run({ action: "import", p12_path: "uploads/mine.p12", password: "fixture-password" });
    expect(right.success).toBe(true);
    expect(profile()).toMatchObject({ p12: FIXTURE_P12, password: "fixture-password", source: "imported" });
    expect(right.output).toContain("uploads/mine.p12 is still in the workspace");
    expect(right.output).not.toContain("fixture-password");
  });

  it("sets the picture alone, only a PNG or JPEG, and only on a signature that exists", async () => {
    expect((await run({ action: "picture", picture_path: "uploads/signature.png" })).error).toMatch(/^No signature is set up yet/);
    await run({ action: "create", name: "Mira Lindqvist" });
    const gif = await run({ action: "picture", picture_path: "uploads/signature.gif" });
    expect(gif.error).toBe("picture_path: the signature picture must be a PNG or JPEG file.");
    const set = await run({ action: "picture", picture_path: "uploads/signature.png" });
    expect(set.success).toBe(true);
    expect(profile()).toMatchObject({ p12: CERTIFICATE, image: PNG.toString("base64") });
  });

  it("takes the picture the person sent in the chat, which under the object store is on no disk", async () => {
    // Session 305ed021 (2026-12-18): the signature came as a chat upload, and the tool read the disk
    // alone, so it answered "there is no file" for the picture the person had just sent.
    const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a handwritten signature")]);
    uploads.set("uploads/chat-1/1797000000000-sign.jpg", JPEG);
    const made = await run({ action: "create", name: "Mira Lindqvist", picture_path: "uploads/chat-1/1797000000000-sign.jpg" });
    expect(made.success).toBe(true);
    expect(profile()).toMatchObject({ name: "Mira Lindqvist", image: JPEG.toString("base64") });

    const missing = await run({ action: "picture", picture_path: "uploads/chat-1/none.jpg" });
    expect(missing.error).toBe("picture_path: there is no file uploads/chat-1/none.jpg in the workspace.");
  });

  it("removes the signature", async () => {
    await run({ action: "create", name: "Mira Lindqvist" });
    expect((await run({ action: "remove" })).output).toBe("The signature was removed. PDFs signed with it stay valid.");
    expect(store.has("pdf-signing")).toBe(false);
  });

  it("stores nothing when the service is not there or fails", async () => {
    state.connected = false;
    expect((await run({ action: "create", name: "Mira Lindqvist" })).error).toBe("The PDF service (pdf) is not connected, so no certificate can be made now.");
    state.connected = true;
    state.failure = "the name is empty";
    expect((await run({ action: "create", name: "Mira Lindqvist" })).error).toBe("the name is empty");
    expect((await run({ action: "create", name: "  " })).error).toBe("name: the signer's name is needed to make a certificate.");
    expect(store.size).toBe(0);
  });
});
