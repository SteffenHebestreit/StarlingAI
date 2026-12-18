/**
 * Files carried to and from an MCP server that does not see the workspace (`carryFiles` in its
 * config): a service in its own container, such as docker/pdf-mcp.
 *
 * The server marks the arguments that name files with `x-file` in its input schema: "input" (a file
 * it reads; a path or a list of paths), "output" (a file it writes) or "output-dir" (a folder it
 * writes into). Each input is read from the workspace (an upload from the upload store, where it
 * lives under the s3 backend) and sent in the request's `_meta` under
 * FILES_META (path -> base64). Each output comes back as an embedded resource `workspace:<path>`
 * and is written here, under generated/ as every tool's writes are. The output arguments are set to
 * the path the file will really have before the call, so the server's answer names that path; a
 * file for any other path is refused, so a server writes only where the call said. The caller's
 * time zone goes along too (TIME_ZONE_META), where their browser reported one: such a server's
 * own clock is UTC, and a time it writes into a document is read by the person.
 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { ToolContext } from "../tools/registry.js";
import { overwriteGuard, resolvePathWithinWorkspace, resolveWorkspaceWritePath } from "../tools/workspace-path.js";

export const FILES_META = "starlingai/files";
export const TIME_ZONE_META = "starlingai/time_zone";
/** What one call carries at most, inputs together, unless the server's config says otherwise. */
export const DEFAULT_CARRY_MAX_BYTES = 64 * 1024 * 1024;
const WORKSPACE_URI = "workspace:";

export type FileRole = "input" | "output" | "output-dir";

/** The arguments a tool's input schema marks as files, by name. */
export function fileArguments(inputSchema: Record<string, unknown>): Map<string, FileRole> {
  const roles = new Map<string, FileRole>();
  const properties = inputSchema["properties"];
  if (!properties || typeof properties !== "object") return roles;
  for (const [name, schema] of Object.entries(properties as Record<string, unknown>)) {
    const role = schema && typeof schema === "object" ? (schema as Record<string, unknown>)["x-file"] : undefined;
    if (role === "input" || role === "output" || role === "output-dir") roles.set(name, role);
  }
  return roles;
}

export interface CarriedCall {
  /** The call's arguments with every file argument set to its workspace-relative path. */
  args: Record<string, unknown>;
  /** The inputs, workspace-relative path -> base64. */
  files: Record<string, string>;
  /** Where the server may write: these files, and anything inside these folders. */
  outputs: Set<string>;
  outputDirs: string[];
  overwrite: boolean;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const readableSize = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${Math.floor(bytes / (1024 * 1024))} MB` : `${Math.floor(bytes / 1024)} KB`;

/**
 * The call as the server gets it: inputs read, outputs placed. Refused, before anything is sent,
 * when an input is missing or names protected data, the inputs are too large together, a path
 * leaves the workspace, or an output exists and the call does not say `overwrite: true`.
 */
export async function prepareCarriedCall(
  args: Record<string, unknown>,
  roles: Map<string, FileRole>,
  ctx: ToolContext | undefined,
  maxBytes = DEFAULT_CARRY_MAX_BYTES,
): Promise<Outcome<CarriedCall>> {
  const overwrite = args["overwrite"] === true;
  const call: CarriedCall = { args: { ...args }, files: {}, outputs: new Set(), outputDirs: [], overwrite };
  if (roles.size === 0) return { ok: true, value: call };
  const workspace = ctx?.workspacePath;
  if (!workspace) return fail("This tool works on workspace files, and this call has no workspace.");
  let total = 0;
  const tooLarge = `The files of this call are larger than ${readableSize(maxBytes)} together.`;
  try {
    for (const [name, role] of roles) {
      const value = args[name];
      if (value === undefined || value === null || value === "") continue;
      if (role === "input") {
        const paths = Array.isArray(value) ? value : [value];
        const placed: string[] = [];
        for (const path of paths) {
          if (typeof path !== "string" || !path.trim()) return fail(`${name}: expected a workspace path, got ${JSON.stringify(path)}.`);
          const { resolved, relativePath } = resolvePathWithinWorkspace(path.trim(), workspace);
          if (!(relativePath in call.files)) {
            // The file tools' denylist (secrets, runtime state, a link to either): what read_file
            // may not read is not sent to a service either. Loaded on use, as the upload store does.
            const { guardPath } = await import("../tools/filesystem.js");
            if (!guardPath(path.trim(), workspace).safe) return fail(`${name}: ${relativePath} is protected workspace data.`);
            const info = await stat(resolved).catch(() => undefined);
            let bytes: Uint8Array | null = null;
            if (info?.isFile()) {
              if (total + info.size > maxBytes) return fail(tooLarge);
              bytes = await readFile(resolved);
            } else {
              // Under `storage.backend: "s3"` (the compose default) an upload lives only in the
              // object store, never on the workspace disk; it is read from the caller's own root.
              const { getUpload } = await import("../storage/object-store.js");
              bytes = await getUpload(relativePath);
            }
            if (!bytes) return fail(`${name}: there is no file ${relativePath} in the workspace.`);
            total += bytes.byteLength;
            if (total > maxBytes) return fail(tooLarge);
            call.files[relativePath] = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
          }
          placed.push(relativePath);
        }
        call.args[name] = Array.isArray(value) ? placed : placed[0];
        continue;
      }
      if (typeof value !== "string" || !value.trim()) return fail(`${name}: expected a workspace path, got ${JSON.stringify(value)}.`);
      const { resolved, relativePath } = resolveWorkspaceWritePath(value.trim(), workspace);
      if (role === "output") {
        const refused = await overwriteGuard(resolved, relativePath, overwrite);
        if (refused) return fail(refused);
        call.outputs.add(relativePath);
      } else {
        call.outputDirs.push(relativePath);
      }
      call.args[name] = relativePath;
    }
  } catch (err) {
    return fail(message(err));
  }
  return { ok: true, value: call };
}

interface ContentPart {
  type: string;
  text?: string;
}

type ResourceFields = { uri?: unknown; blob?: unknown; mimeType?: unknown };

export interface KeptOutputs<P extends ContentPart> {
  /** The answer's other parts, as they came. */
  rest: P[];
  /** A line for each kept file the answer's text does not already name. */
  notes: string[];
  artifacts: Array<Record<string, unknown>>;
}

/**
 * Writes the files a carried call's answer holds. All or nothing: a file the call did not ask for,
 * or one that exists by now without `overwrite`, keeps every file of the answer from being written.
 */
export async function keepCarriedOutputs<P extends ContentPart>(
  parts: P[],
  call: CarriedCall,
  ctx: ToolContext | undefined,
): Promise<Outcome<KeptOutputs<P>>> {
  const rest: P[] = [];
  const pending: Array<{ resolved: string; relativePath: string; bytes: Buffer; mimeType?: string }> = [];
  for (const part of parts) {
    const resource = part.type === "resource" ? (part as { resource?: ResourceFields }).resource : undefined;
    const uri = resource?.uri;
    if (typeof uri !== "string" || !uri.startsWith(WORKSPACE_URI)) {
      rest.push(part);
      continue;
    }
    const workspace = ctx?.workspacePath;
    if (!workspace) return fail("The server sent a file back, and this call has no workspace to keep it in.");
    const blob = resource?.blob;
    if (typeof blob !== "string") return fail(`The server sent ${uri} without its contents; nothing was saved.`);
    const named = uri.slice(WORKSPACE_URI.length);
    let target: { resolved: string; relativePath: string };
    try {
      target = resolveWorkspaceWritePath(named, workspace);
    } catch (err) {
      return fail(`The server sent a file for ${named}, which cannot be saved: ${message(err)}. Nothing was saved.`);
    }
    const { resolved, relativePath } = target;
    const asked = call.outputs.has(relativePath) || call.outputDirs.some((dir) => relativePath.startsWith(`${dir}/`));
    if (!asked) return fail(`The server sent a file for ${named}, which the call did not ask for. Nothing was saved.`);
    if (pending.some((file) => file.relativePath === relativePath)) return fail(`The server sent ${relativePath} twice. Nothing was saved.`);
    const refused = await overwriteGuard(resolved, relativePath, call.overwrite);
    if (refused) return fail(`${refused} Nothing was saved.`);
    const mimeType = typeof resource?.mimeType === "string" ? resource.mimeType : undefined;
    pending.push({ resolved, relativePath, bytes: Buffer.from(blob, "base64"), mimeType });
  }
  const text = rest.map((part) => (part.type === "text" ? part.text ?? "" : "")).join("\n");
  const notes: string[] = [];
  const artifacts: Array<Record<string, unknown>> = [];
  for (const [index, file] of pending.entries()) {
    try {
      await mkdir(dirname(file.resolved), { recursive: true });
      await writeFile(file.resolved, file.bytes);
    } catch (err) {
      const saved = pending.slice(0, index).map((done) => done.relativePath);
      return fail(`${file.relativePath} could not be saved: ${message(err)}.${saved.length > 0 ? ` Saved before that: ${saved.join(", ")}.` : ""}`);
    }
    if (!text.includes(file.relativePath)) notes.push(`Saved ${file.relativePath}.`);
    artifacts.push({
      outputPath: file.relativePath,
      filename: basename(file.relativePath),
      bytes: file.bytes.byteLength,
      ...(file.mimeType ? { contentType: file.mimeType } : {}),
      ...(file.mimeType === "application/pdf" ? { previewMode: "pdf" } : {}),
    });
  }
  return { ok: true, value: { rest, notes, artifacts } };
}
