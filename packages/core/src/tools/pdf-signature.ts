/**
 * pdf_signature_setup — the caller's own signature for signing PDFs.
 *
 * The PDF service (docker/pdf-mcp) signs with whatever signing profile a call carries; the gateway
 * sends the calling person's own, from the credential store (`personalMeta` in the server's config,
 * mcp/personal-meta.ts). This tool keeps that profile: a PKCS#12 certificate with its password, and
 * optionally a picture of the handwritten signature the signature box shows. The certificate is
 * made by the service and goes straight into the store, or comes from a .p12 the person uploads;
 * it is never written to the workspace and never shown.
 */
import { randomBytes } from "node:crypto";
import { createSecureContext } from "node:tls";
import { registerTool, type ToolContext, type ToolResult } from "./registry.js";
import { readWorkspaceFileOrUpload } from "./workspace-or-upload.js";
import { getConfig } from "../config/loader.js";
import { deleteCredential, getCredential, setCredential } from "../credentials/store.js";
import { personalCredentialName } from "../mcp/personal-meta.js";
import { FILES_META } from "../mcp/carry-files.js";

/** The `_meta` key the PDF service reads a signing profile from. */
export const SIGNING_META = "starlingai/signing";
const MAX_P12_BYTES = 1024 * 1024;
const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

export interface SigningProfile {
  p12: string;
  password: string;
  image?: string;
  name?: string;
  source: "created" | "imported";
  since: string;
}

const fail = (error: string): ToolResult => ({ success: false, output: "", error });
const done = (output: string): ToolResult => ({ success: true, output });

/** The server that signs, and the credential its profiles are stored under; undefined when none is configured. */
function signingService(): { server: string; credential: string } | undefined {
  for (const [server, cfg] of Object.entries(getConfig().mcp?.servers ?? {})) {
    const entry = cfg.personalMeta?.[SIGNING_META];
    if (entry) return { server, credential: entry.credential };
  }
  return undefined;
}

async function readWorkspaceFile(path: unknown, what: string, maxBytes: number, ctx: ToolContext | undefined): Promise<Buffer | string> {
  if (typeof path !== "string" || !path.trim()) return `${what}: a workspace path is needed.`;
  if (!ctx?.workspacePath) return "This call has no workspace to read from.";
  // A picture or certificate the person sent in the chat is an upload: under the object store it is
  // on no disk, and read from the disk alone it was "no file" (session 305ed021, 2026-12-18).
  const read = await readWorkspaceFileOrUpload(path, ctx.workspacePath, { maxBytes });
  if (read.ok) return read.bytes;
  switch (read.reason) {
    case "escapes": return `${what}: ${path.trim()} is not a path within the workspace.`;
    case "protected": return `${what}: ${read.relativePath} is protected workspace data.`;
    case "too_large": return `${what}: ${read.relativePath} is larger than ${Math.floor(maxBytes / 1024)} KB.`;
    default: return `${what}: there is no file ${read.relativePath} in the workspace.`;
  }
}

/** A PNG or JPEG, base64; or why not. */
async function readPicture(path: unknown, ctx: ToolContext | undefined): Promise<{ image: string } | { error: string }> {
  const bytes = await readWorkspaceFile(path, "picture_path", MAX_PICTURE_BYTES, ctx);
  if (typeof bytes === "string") return { error: bytes };
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!png && !jpeg) return { error: "picture_path: the signature picture must be a PNG or JPEG file." };
  return { image: bytes.toString("base64") };
}

function storedProfile(name: string): SigningProfile | undefined {
  const raw = getCredential(name);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as SigningProfile;
    return typeof parsed.p12 === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function describe(profile: SigningProfile): string {
  const who = profile.name ? `a certificate for ${profile.name}` : "a certificate";
  const how = profile.source === "created" ? `made here on ${profile.since.slice(0, 10)}` : `imported on ${profile.since.slice(0, 10)}`;
  const picture = profile.image
    ? "with a picture of the handwritten signature in the signature box"
    : "without a picture of the handwritten signature (the signature box shows the name and time only)";
  return `${who}, ${how}, ${picture}`;
}

async function createCertificate(
  server: string,
  args: Record<string, unknown>,
): Promise<{ p12: string; password: string } | { error: string }> {
  const { getMcpConnections } = await import("../mcp/registry.js");
  const connection = getMcpConnections().get(server);
  if (!connection) return { error: `The PDF service (${server}) is not connected, so no certificate can be made now.` };
  const password = randomBytes(24).toString("base64url");
  const result = await connection.client.callTool({
    name: "pdf_make_certificate",
    arguments: {
      output_path: "signature.p12",
      name: args["name"],
      password,
      ...(typeof args["email"] === "string" && args["email"].trim() ? { email: args["email"].trim() } : {}),
      ...(typeof args["organization"] === "string" && args["organization"].trim() ? { organization: args["organization"].trim() } : {}),
    },
    // Carried mode with nothing to read: the certificate comes back in the answer, not onto a disk.
    _meta: { [FILES_META]: {} },
  });
  const parts = (result.content ?? []) as Array<{ type: string; text?: string; resource?: { uri?: string; blob?: string } }>;
  if (result.isError) return { error: parts.map((part) => part.text ?? "").join(" ").trim() || "The PDF service could not make the certificate." };
  const blob = parts.find((part) => part.type === "resource" && part.resource?.uri === "workspace:signature.p12")?.resource?.blob;
  if (typeof blob !== "string") return { error: "The PDF service answered without the certificate." };
  return { p12: blob, password };
}

registerTool({
  name: "pdf_signature_setup",
  description:
    "Sets up, shows or removes the caller's own signature for signing PDFs with the PDF service's pdf_sign: a "
    + "signing certificate kept encrypted in the credential store (never in the workspace, never shown), plus "
    + "optionally a picture of the handwritten signature for the signature box. action: 'status' says what is set "
    + "up; 'create' makes a new self-signed certificate in the given name; 'import' takes the person's own .p12 or "
    + ".pfx file from the workspace with its password (e.g. one issued by a certification authority); 'picture' "
    + "sets or replaces the handwritten-signature picture alone; 'remove' deletes the signature. Each person has "
    + "their own; only the person themself can set it up.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["status", "create", "import", "picture", "remove"], description: "What to do." },
      name: { type: "string", description: "create: the signer's full name as it should appear in signatures." },
      email: { type: "string", description: "create: the signer's e-mail address (optional)." },
      organization: { type: "string", description: "create: the signer's organisation (optional)." },
      p12_path: { type: "string", description: "import: workspace path of the .p12 or .pfx file." },
      password: { type: "string", description: "import: the password of that file." },
      picture_path: { type: "string", description: "create, import or picture: workspace path of a PNG or JPEG of the handwritten signature." },
    },
    required: ["action"],
  },
  async execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const service = signingService();
    if (!service) return fail("No PDF signing service is configured (an MCP server with personalMeta for starlingai/signing).");
    const stored = personalCredentialName(service.credential);
    if (!stored) return fail("This run is for nobody in particular, and a signature belongs to one person: set it up from that person's own chat.");
    const action = args["action"];
    const existing = storedProfile(stored);

    if (action === "status") {
      return done(existing ? `A signature is set up: ${describe(existing)}.` : "No signature is set up yet. 'create' makes one; 'import' takes an existing .p12 file.");
    }
    if (action === "remove") {
      if (!existing) return done("No signature was set up; nothing to remove.");
      deleteCredential(stored);
      return done("The signature was removed. PDFs signed with it stay valid.");
    }

    let picture: string | undefined;
    if (args["picture_path"] !== undefined && args["picture_path"] !== "") {
      const read = await readPicture(args["picture_path"], ctx);
      if ("error" in read) return fail(read.error);
      picture = read.image;
    }

    if (action === "picture") {
      if (!existing) return fail("No signature is set up yet: 'create' or 'import' one first (a picture can be passed with it).");
      if (!picture) return fail("picture_path: the picture of the handwritten signature is needed.");
      setCredential(stored, JSON.stringify({ ...existing, image: picture } satisfies SigningProfile));
      return done(`The picture is set. The signature is now ${describe({ ...existing, image: picture })}.`);
    }

    if (action === "create") {
      if (typeof args["name"] !== "string" || !args["name"].trim()) return fail("name: the signer's name is needed to make a certificate.");
      const made = await createCertificate(service.server, { ...args, name: args["name"].trim() });
      if ("error" in made) return fail(made.error);
      const profile: SigningProfile = { ...made, name: args["name"].trim(), source: "created", since: new Date().toISOString(), ...(picture ? { image: picture } : {}) };
      setCredential(stored, JSON.stringify(profile));
      return done(
        `${existing ? "The earlier signature was replaced. " : ""}The signature is set up: ${describe(profile)}. `
        + "It is self-signed: signatures made with it show any later change to the document, and PDF viewers list "
        + "the signer as not verified by a certification authority.",
      );
    }

    if (action === "import") {
      const p12 = await readWorkspaceFile(args["p12_path"], "p12_path", MAX_P12_BYTES, ctx);
      if (typeof p12 === "string") return fail(p12);
      const password = typeof args["password"] === "string" ? args["password"] : "";
      try {
        createSecureContext({ pfx: p12, passphrase: password });
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        return fail(/mac verify|password|decrypt/i.test(why)
          ? "The password does not open this certificate file."
          : `This is not a certificate file that can be used for signing: ${why}`);
      }
      const profile: SigningProfile = {
        p12: p12.toString("base64"), password, source: "imported", since: new Date().toISOString(),
        ...(picture ? { image: picture } : existing?.image ? { image: existing.image } : {}),
      };
      setCredential(stored, JSON.stringify(profile));
      return done(
        `${existing ? "The earlier signature was replaced. " : ""}The signature is set up: ${describe(profile)}. `
        + `The file ${String(args["p12_path"]).trim()} is still in the workspace; it is no longer needed there and can be deleted.`,
      );
    }

    return fail("action: one of status, create, import, picture or remove.");
  },
});
