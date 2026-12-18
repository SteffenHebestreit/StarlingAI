import { readFile, stat } from "node:fs/promises";
import { resolvePathWithinWorkspace } from "./workspace-path.js";

/** The bytes a workspace path names, from the disk or the upload store. */
export type WorkspaceOrUploadRead =
  | { ok: true; bytes: Buffer; relativePath: string }
  | { ok: false; reason: "escapes" | "protected" | "directory" | "missing" | "too_large"; relativePath?: string; size?: number };

/**
 * The bytes of the workspace file at `path`, or of the chat upload the turn named by that path.
 *
 * A chat upload is named to the model by a workspace path ("uploads/<session>/<name>"), but under
 * `storage.backend: "s3"` (the compose default) it lives only in the object store, never on the
 * workspace disk. A tool that read only the disk told the model "there is no file" for the picture
 * the person had just sent: pdf_signature_setup with an uploaded signature (session 305ed021,
 * 2026-12-18), as the PDF service's bridge did until it read the store too. Read here: the disk
 * first, then the store, keyed by the resolved path and read from the caller's own namespace
 * (storage/object-store.ts getUpload); neither for a path the file tools refuse (secrets, runtime
 * state, a link to either: guardPath).
 *
 * `maxBytes` bounds what is read; a larger file is refused before its bytes are loaded from disk.
 */
export async function readWorkspaceFileOrUpload(
  path: string,
  workspacePath: string,
  opts: { maxBytes?: number } = {},
): Promise<WorkspaceOrUploadRead> {
  const named = path.trim();
  let resolved: string;
  let relativePath: string;
  try {
    ({ resolved, relativePath } = resolvePathWithinWorkspace(named, workspacePath));
  } catch {
    return { ok: false, reason: "escapes" };
  }
  // Loaded on use: the file tools' module registers its tools on import.
  const { guardPath } = await import("./filesystem.js");
  if (!guardPath(named, workspacePath).safe) return { ok: false, reason: "protected", relativePath };
  const maxBytes = opts.maxBytes ?? Number.POSITIVE_INFINITY;
  const info = await stat(resolved).catch(() => undefined);
  if (info?.isDirectory()) return { ok: false, reason: "directory", relativePath };
  if (info?.isFile()) {
    if (info.size > maxBytes) return { ok: false, reason: "too_large", relativePath, size: info.size };
    return { ok: true, bytes: await readFile(resolved), relativePath };
  }
  const { getUpload } = await import("../storage/object-store.js");
  const stored = await getUpload(relativePath);
  if (!stored) return { ok: false, reason: "missing", relativePath };
  if (stored.byteLength > maxBytes) return { ok: false, reason: "too_large", relativePath, size: stored.byteLength };
  return { ok: true, bytes: Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength), relativePath };
}
