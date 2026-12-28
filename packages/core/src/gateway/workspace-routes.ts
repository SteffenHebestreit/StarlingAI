/**
 * Workspace file routes — upload / download / delete / archive / preview /
 * served-site proxy for files under the agent workspace volume. Every path is resolved
 * through resolvePathWithinWorkspace so a request can never escape the workspace
 * boundary. Extracted verbatim from gateway/index.ts (god-file seam).
 */
import type { Context, Hono } from "hono";
import { readFile, writeFile, stat, lstat, readdir, mkdir, realpath, unlink } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ZipFile } from "yazl";
import { verifyToken, extractBearerToken, authenticatedUser, authenticatedUserFromToken, callerIdentity, userHasRole } from "./auth.js";
import type { Identity } from "../runtime/accounts.js";
import { getConfig } from "../config/loader.js";
import {
  containedWorkspaceRealPath,
  resolvePathWithinWorkspace,
  userWorkspaceRoot,
  GENERATED_SUBDIR,
  UPLOADS_SUBDIR,
  type WorkspaceContainmentOptions,
  type WorkspaceRealPath,
} from "../tools/workspace-path.js";
import { removeContainedWorkspaceDir, removeContainedWorkspaceFile, WorkspaceContainmentError } from "../tools/workspace-containment.js";
import { runWithRequestContext, currentUserId } from "../runtime/request-context.js";
import { AccountNotThreadedError } from "../runtime/user-scope.js";
import { getServedApp, injectBaseHref } from "../tools/serve-app.js";
import { buildContentDisposition } from "./content-disposition.js";
import { logUnexpectedError, unexpectedErrorAnswer } from "./error-answer.js";
import { logAudit } from "../audit/logger.js";

// CSP for agent-authored workspace previews. The artifact renders inside a
// sandboxed (allow-scripts, opaque-origin) iframe — that sandbox is the real
// isolation boundary: the artifact cannot reach the dashboard origin, its
// cookies/token storage, forms, popups, or top-level navigation regardless of
// this header. The CSP is defense-in-depth for RESOURCE LOADING, and must let
// real artifacts render: generated docs/decks/apps pull libraries (reveal.js,
// chart.js, mermaid, highlight.js, katex, three.js, d3, …) from arbitrary CDNs
// and use inline <script>/<style>, so script/style/font/img/connect allow any
// https: origin plus inline/eval. What stays locked down is what the sandbox
// does not already cover and an artifact never legitimately needs: plugins
// (object-src 'none'), <base> hijacking (base-uri 'none'), and form submission
// (form-action 'none'). `frame-ancestors` is intentionally omitted so the
// dashboard can embed the preview even from a different origin (e.g. `pnpm
// web:dev` on :3001 → gateway). NOTE: the nginx front-door must NOT layer its
// stricter dashboard CSP on top of this (see docker/web/nginx.conf, location
// /api/) or the browser enforces the intersection and blocks CDN libraries.
const WORKSPACE_PREVIEW_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:",
  "style-src 'self' 'unsafe-inline' https:",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https:",
  "connect-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  "frame-src 'self' data: blob:",
  "form-action 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join("; ");

/**
 * The caller a token in a query string or a cookie names, or null when it names none. The routes
 * below take their token that way (an iframe, or a page's own sub-resource requests, cannot set an
 * Authorization header), so the /api middleware, which refuses a signed token whose account is
 * gone, never sees it. Under multi-user auth the caller is resolved against the stores here the
 * same way: a deleted account's token, or one bound to an account id its name no longer holds, is
 * refused. Without multi-user auth the token's signature is all there is to check, as before.
 */
async function bareTokenCaller(token: string | undefined | null): Promise<{ identity: Identity | undefined } | null> {
  if (!token) return null;
  if (getConfig().auth?.enabled === true) {
    const user = await authenticatedUserFromToken(token);
    return user ? { identity: callerIdentity(user) } : null;
  }
  const payload = await verifyToken(token);
  if (!payload) return null;
  return { identity: typeof payload.sub === "string" ? { userId: payload.sub } : undefined };
}

/** An archive refused for an entry that is no file, directory or link (a socket, a pipe): it names the entry. */
class UnsupportedArchiveEntryError extends Error {
  constructor(archivePath: string) {
    super(`Unsupported workspace entry for archive: ${archivePath}`);
    this.name = "UnsupportedArchiveEntryError";
  }
}

/** What emptying a generated/ removed, and what stayed. */
interface GeneratedTally {
  removed: number;
  failed: number;
  /** The first failure's error code, or its message. */
  firstError: string;
}

export function registerWorkspaceRoutes(app: Hono): void {
  /**
   * THESE ROUTES CARRY THEIR OWN IDENTITY.
   *
   * The artifact zone they resolve is per-user, and the /api/* middleware in gateway/index.ts
   * is what normally establishes the ambient caller. Depending on that is exactly the kind of
   * dependency that fails silently: mount this file without the middleware — a test harness, a
   * second app instance, a future refactor — and every resolution below quietly falls back to
   * the SHARED zone, serving one account's artifacts to another with no error anywhere. So the
   * context is established here too. Idempotent: when the outer middleware already set it, this
   * resolves the same username from the same header.
   */
  app.use("/api/workspace/*", async (c, next) => {
    if (currentUserId()) return next();
    const caller = await authenticatedUser(c.req.header("Authorization"));
    return runWithRequestContext({ identity: callerIdentity(caller) }, () => next());
  });

  function guessWorkspaceContentType(filePath: string): string {
    const extension = extname(filePath).toLowerCase();
    const contentTypes: Record<string, string> = {
      // Web
      ".html": "text/html; charset=utf-8",
      ".htm": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".mjs": "text/javascript; charset=utf-8",
      ".ts": "text/plain; charset=utf-8",
      ".jsx": "text/plain; charset=utf-8",
      ".tsx": "text/plain; charset=utf-8",
      // Documents
      ".md": "text/markdown; charset=utf-8",
      ".txt": "text/plain; charset=utf-8",
      ".pdf": "application/pdf",
      ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ".doc": "application/msword",
      ".odt": "application/vnd.oasis.opendocument.text",
      ".rtf": "application/rtf",
      // Spreadsheets
      ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ".xls": "application/vnd.ms-excel",
      ".ods": "application/vnd.oasis.opendocument.spreadsheet",
      ".csv": "text/csv; charset=utf-8",
      // Presentations
      ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ".ppt": "application/vnd.ms-powerpoint",
      ".odp": "application/vnd.oasis.opendocument.presentation",
      // Data
      ".json": "application/json; charset=utf-8",
      ".jsonc": "application/json; charset=utf-8",
      ".jsonl": "application/json; charset=utf-8",
      ".yaml": "application/yaml; charset=utf-8",
      ".yml": "application/yaml; charset=utf-8",
      ".xml": "application/xml; charset=utf-8",
      ".toml": "text/plain; charset=utf-8",
      ".sql": "text/plain; charset=utf-8",
      ".sh": "text/plain; charset=utf-8",
      ".py": "text/plain; charset=utf-8",
      ".log": "text/plain; charset=utf-8",
      // Images
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
      ".svg": "image/svg+xml",
      ".ico": "image/x-icon",
      ".bmp": "image/bmp",
      ".tiff": "image/tiff",
      ".avif": "image/avif",
      // Audio
      ".wav": "audio/wav",
      ".mp3": "audio/mpeg",
      ".m4a": "audio/mp4",
      ".ogg": "audio/ogg",
      ".webm": "audio/webm",
      ".flac": "audio/flac",
      // Video
      ".mp4": "video/mp4",
      ".glb": "model/gltf-binary",
      ".gltf": "model/gltf+json",
      ".stl": "model/stl",
      ".3mf": "model/3mf",
      ".usdz": "model/vnd.usdz+zip",
      ".mov": "video/quicktime",
      ".avi": "video/x-msvideo",
      ".mkv": "video/x-matroska",
      // Archives
      ".zip": "application/zip",
      ".tar": "application/x-tar",
      ".gz": "application/gzip",
      // Fonts
      ".woff": "font/woff",
      ".woff2": "font/woff2",
      ".ttf": "font/ttf",
    };
    return contentTypes[extension] ?? "application/octet-stream";
  }

  function resolveWorkspaceTarget(requestedPath: string, options?: WorkspaceContainmentOptions): { resolved: string; relativePath: string } {
    // THE CALLER'S OWN ROOT. These routes hand workspace files back over HTTP, so resolving
    // them against the shared root would serve one account the other's work no matter how the
    // filesystem is partitioned. Rooting at the ambient caller means a request for
    // "generated/index.html" reads THEIR generated/, and a path aimed at another account
    // escapes this root and is refused by the workspace-boundary check like any other escape.
    // The resolver also holds the path to its zone through any link a sandbox left in that root.
    // A name the listing or an artifact record gave is taken as it is on disk: one a turn left
    // under a repeated root is that file, not the one of the same name in generated/.
    return resolvePathWithinWorkspace(
      requestedPath,
      userWorkspaceRoot(getConfig().workspacePath),
      { ...options, asNamedOnDisk: true },
    );
  }

  /** Whether a path these routes built themselves under a resolved root stays in its zone of the
   *  caller's own root through any link (containedWorkspaceRealPath). */
  function staysInCallerRoot(resolved: string): boolean {
    return staysInCallerZone(resolved) !== null;
  }

  /** Where a path in the caller's own root really is, checked to be in its zone; null when a link
   *  takes it out (containedWorkspaceRealPath). */
  function staysInCallerZone(resolved: string): WorkspaceRealPath | null {
    return containedWorkspaceRealPath(resolved, userWorkspaceRoot(getConfig().workspacePath));
  }

  /** The answer to an error of a workspace path: what it says about the path the caller named, else
   *  that of an unexpected error (a file system's own text repeats the server's whole path). */
  function workspaceErrorAnswer(c: Context, error: unknown): Response {
    if (error instanceof UnsupportedArchiveEntryError) return c.json({ error: error.message }, 400);
    if (error instanceof Error) {
      if (/workspace boundary|relative path within the workspace/i.test(error.message)) {
        return c.json({ error: "Path must stay within the workspace" }, 400);
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: "Workspace path not found" }, 404);
      }
    }
    return unexpectedErrorAnswer(c, error);
  }

  async function addWorkspacePathToZip(zipFile: ZipFile, absolutePath: string, archivePath: string): Promise<void> {
    // lstat: a link inside the archived directory is left out, not followed. One a sandbox made
    // would put whatever it leads to into the archive (a file of the gateway's, another account's
    // directory, or the directory itself again), and the size estimate below never counted it.
    const fileStat = await lstat(absolutePath);
    if (fileStat.isSymbolicLink()) return;
    const normalizedArchivePath = archivePath.replace(/\\/g, "/");

    if (fileStat.isFile()) {
      zipFile.addFile(absolutePath, normalizedArchivePath);
      return;
    }

    if (!fileStat.isDirectory()) {
      throw new UnsupportedArchiveEntryError(normalizedArchivePath);
    }

    const entries = await readdir(absolutePath, { withFileTypes: true });
    if (entries.length === 0) {
      zipFile.addEmptyDirectory(normalizedArchivePath);
      return;
    }

    for (const entry of entries) {
      await addWorkspacePathToZip(zipFile, resolve(absolutePath, entry.name), `${normalizedArchivePath}/${entry.name}`);
    }
  }

  async function estimateDirectorySize(dirPath: string): Promise<{ totalBytes: number; entryCount: number }> {
    let totalBytes = 0;
    let entryCount = 0;
    const visit = async (current: string) => {
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        entryCount++;
        const fullPath = resolve(current, entry.name);
        if (entry.isFile()) {
          const fileStat = await stat(fullPath);
          totalBytes += fileStat.size;
        } else if (entry.isDirectory()) {
          await visit(fullPath);
        }
      }
    };
    await visit(dirPath);
    return { totalBytes, entryCount };
  }

  async function buildWorkspaceArchiveBuffer(absolutePath: string, archiveRoot: string): Promise<Buffer> {
    const zipFile = new ZipFile();
    const chunks: Buffer[] = [];

    const bufferPromise = new Promise<Buffer>((resolvePromise, rejectPromise) => {
      zipFile.outputStream.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      zipFile.outputStream.on("end", () => {
        resolvePromise(Buffer.concat(chunks));
      });
      zipFile.outputStream.on("error", rejectPromise);
    });

    await addWorkspacePathToZip(zipFile, absolutePath, archiveRoot);
    zipFile.end();
    return bufferPromise;
  }

  // ── Workspace file upload ────────────────────────────────────────────────
  // POST /api/workspace/upload
  //   Multipart form: field "file" — any file type
  //   Optional form field "subdir" — subdirectory under workspace (default: "uploads")
  //   Returns: { workspacePath: "<configured-workspace>/uploads/foo.png", relativePath: "uploads/foo.png", filename: "foo.png" }
  // Saves the uploaded file into the workspace volume so agents can access it.

  app.post("/api/workspace/upload", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const formData = await c.req.raw.formData();
    const uploadedFile = formData.get("file");
    if (!(uploadedFile instanceof File)) {
      return c.json({ error: "file field is required" }, 400);
    }

    // THE DESTINATION IS RESOLVED, NOT ACCEPTED. This route builds its own path with a
    // `resolve` + prefix check and never goes through resolvePathWithinWorkspace, so the
    // caller-supplied subdir was the one workspace write in the gateway answering to nobody's
    // zone rules — "generated/users/<someone-else>" matches that character class and lands in
    // their partition. It goes through the same resolver every tool uses now.
    const subdirRaw = formData.get("subdir");
    const requestedSubdir = (typeof subdirRaw === "string" && /^[\w/-]+$/.test(subdirRaw))
      ? subdirRaw
      : UPLOADS_SUBDIR;

    // Sanitise filename: keep extension, replace unsafe characters
    const ext = extname(uploadedFile.name);
    const safeName = basename(uploadedFile.name, ext)
      .replace(/[^\w\s.-]/g, "_")
      .replace(/\s+/g, "_")
      .slice(0, 120) + ext;

    const workspaceRoot = getConfig().workspacePath;
    let subdir: string;
    let targetDir: string;
    try {
      const resolvedSubdir = resolveWorkspaceTarget(requestedSubdir);
      subdir = resolvedSubdir.relativePath;
      targetDir = resolvedSubdir.resolved;
    } catch (error) {
      return workspaceErrorAnswer(c, error);
    }
    const targetPath = resolve(targetDir, safeName);

    // Prevent path traversal, and a write through a link a sandbox left at the name.
    if (!targetPath.startsWith(resolve(workspaceRoot)) || !staysInCallerRoot(targetPath)) {
      return c.json({ error: "Invalid upload path" }, 400);
    }

    try {
      const buffer = new Uint8Array(await uploadedFile.arrayBuffer());

      // Fail-closed virus scan BEFORE the file lands in the workspace volume that agents
      // and the /api/workspace/file serve endpoint read from — the same "every upload is
      // scanned" contract the document/attachment handlers enforce. This path writes to
      // the workspace (not the object store) by design, so it scans in place rather than
      // routing through scanAndStoreUpload. Infected → 422; scanner down/errored → 503.
      const relativePath = `${subdir}/${safeName}`;
      try {
        const { scanBytes } = await import("../storage/scanner.js");
        const verdict = await scanBytes(buffer);
        if (verdict.oversize) {
          logAudit("upload_oversize_rejected", { key: relativePath, size: buffer.length, route: "workspace/upload" }, { severity: "warn" });
          return c.json({ error: "Upload rejected — the file is too large to virus-scan. Reduce its size, or raise storage.scan.maxScanBytes / disable storage.scan.rejectOverMaxBytes." }, 422);
        }
        if (!verdict.clean) {
          logAudit("upload_infected", { key: relativePath, signature: verdict.signature ?? "unknown", route: "workspace/upload" }, { severity: "warn" });
          return c.json({ error: `Upload rejected — malware detected (${verdict.signature ?? "unknown"}).` }, 422);
        }
      } catch (err) {
        logAudit("upload_scan_failed", { key: relativePath, error: err instanceof Error ? err.message : String(err), route: "workspace/upload" }, { severity: "error" });
        return c.json({ error: "Upload scanning is temporarily unavailable — please try again." }, 503);
      }

      await mkdir(targetDir, { recursive: true });
      await writeFile(targetPath, buffer);

      return c.json({
        workspacePath: `${workspaceRoot}/${subdir}/${safeName}`,
        relativePath,
        filename: safeName,
      });
    } catch (error) {
      return unexpectedErrorAnswer(c, error);
    }
  });

  const WORKSPACE_FILE_MAX_BYTES = 256 * 1024 * 1024; // 256 MB
  const WORKSPACE_ARCHIVE_MAX_BYTES = 512 * 1024 * 1024; // 512 MB
  const WORKSPACE_ARCHIVE_MAX_ENTRIES = 10_000;

  app.get("/api/workspace/file", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const requestedPath = c.req.query("path")?.trim();
    if (!requestedPath) {
      return c.json({ error: "path query parameter is required" }, 400);
    }

    const disposition = c.req.query("disposition") === "attachment" ? "attachment" : "inline";

    try {
      const { resolved, relativePath } = resolveWorkspaceTarget(requestedPath);
      const fileStat = await stat(resolved);
      if (!fileStat.isFile()) {
        return c.json({ error: "Requested workspace path is not a file" }, 400);
      }
      if (fileStat.size > WORKSPACE_FILE_MAX_BYTES) {
        return c.json({ error: `File too large (${Math.round(fileStat.size / 1024 / 1024)} MB). Maximum is ${WORKSPACE_FILE_MAX_BYTES / 1024 / 1024} MB.` }, 413);
      }

      const bytes = await readFile(resolved);
      const filename = basename(resolved);
      return c.body(bytes, 200, {
        "Content-Type": guessWorkspaceContentType(filename),
        "Content-Disposition": buildContentDisposition(filename, disposition),
        "X-Workspace-Path": relativePath,
      });
    } catch (error) {
      return workspaceErrorAnswer(c, error);
    }
  });

  // ── Workspace file delete ────────────────────────────────────────────────
  // DELETE /api/workspace/file?path=<rel>
  // Removes one regular file under generated/ in the caller's own workspace root: 204 when it was
  // removed, 404 when it is not there, 400 for a directory, a path outside that root, or one
  // outside generated/. A file a turn wrote by mistake (an E2E run that created the file it was
  // told not to create) had no way back short of the host filesystem, so the next run started
  // from the wrong state.
  const outsideDeleteZone = `Only a file under ${GENERATED_SUBDIR}/ can be deleted`;
  app.delete("/api/workspace/file", async (c) => {
    // THE ROLE IS CHECKED HERE TOO. The /api/* gate in gateway/index.ts refuses mutating verbs to
    // a viewer, but only under multi-user auth and only when this file is mounted behind it. A
    // delete is not something to leave to that: mounted without the gate, every valid token could
    // remove files. A token with no role claim counts as operator (normalizeRole), so the
    // single-operator token keeps working with auth off.
    const caller = await authenticatedUser(c.req.header("Authorization"));
    if (!caller) return c.json({ error: "Unauthorized" }, 401);
    if (!userHasRole(caller, "operator")) {
      logAudit("rbac_denied", {
        username: caller.username,
        role: caller.role,
        method: "DELETE",
        path: c.req.path,
      }, { userId: caller.username, severity: "warn" });
      return c.json({ error: "Operator role required for this action" }, 403);
    }

    const requestedPath = c.req.query("path")?.trim();
    if (!requestedPath) {
      return c.json({ error: "path query parameter is required" }, 400);
    }

    try {
      // A link at the path itself is what is removed (unlink does not follow it), so only the
      // directories on the way to it are held to the zone here; the check below does the rest.
      const { resolved, relativePath } = resolveWorkspaceTarget(requestedPath, { final: "link" });
      // ONLY THE ZONE A TURN WRITES TO. The caller's root, which the GET serves, holds more than a
      // turn's output: the config shards (agents/, jobs/, scenes/) when auth is off and it is the
      // shared root, and the deployment ledgers and the memory store under the state dir. A
      // turn's own files land under generated/ (resolveWorkspaceWritePath), so that is the one
      // zone a delete may reach. Anything else is refused before the filesystem is asked whether
      // the file exists.
      if (relativePath.split("/")[0] !== GENERATED_SUBDIR) {
        return c.json({ error: outsideDeleteZone }, 400);
      }
      const fileStat = await stat(resolved);
      if (!fileStat.isFile()) {
        return c.json({ error: "Requested workspace path is not a file" }, 400);
      }
      // The checks above compare path strings. A directory link inside the caller's root that
      // points at another account's root passes them, and so does a link inside generated/ that
      // points back at the root, and unlink would then remove a file out there. So the directory
      // the file really sits in has to be under generated/ of the real root as well.
      const [realRoot, realParent] = await Promise.all([
        realpath(userWorkspaceRoot(getConfig().workspacePath)),
        realpath(dirname(resolved)),
      ]);
      const fromRoot = relative(realRoot, realParent);
      if (fromRoot.startsWith("..") || isAbsolute(fromRoot)) {
        return c.json({ error: "Path must stay within the workspace" }, 400);
      }
      if (fromRoot.split(sep)[0] !== GENERATED_SUBDIR) {
        return c.json({ error: outsideDeleteZone }, 400);
      }

      await unlink(resolved);
      return c.body(null, 204, { "X-Workspace-Path": relativePath });
    } catch (error) {
      return workspaceErrorAnswer(c, error);
    }
  });

  // ── Empty the caller's generated/ ────────────────────────────────────────
  // DELETE /api/workspace/generated[?scope=account]
  // Removes everything under generated/ in the caller's own workspace root, and keeps the directory:
  // 200 { removed } with the entries removed (files, links and directories; 0 without a generated/),
  // 500 { error, removed, failed } when an entry stayed, 400 when generated/ is not a directory of
  // that root, 403 when the caller has no root of its own, 409 when `scope=account` was asked for
  // and the caller's root is the deployment's shared one. The E2E harness calls it before each
  // attempt: the eval account's turns had left files there since its first run, and later turns read
  // them as evidence (a reply answered from a two-day-old briefing, another cited a chart an earlier
  // run had made; 2026-10-10).
  app.delete("/api/workspace/generated", async (c) => {
    // OPERATOR, AS FOR ONE FILE ABOVE, and checked here for the same reason. A viewer may not delete
    // one file of its own, so not all of them either; the harness empties eval's, an operator's.
    const caller = await authenticatedUser(c.req.header("Authorization"));
    if (!caller) return c.json({ error: "Unauthorized" }, 401);
    if (!userHasRole(caller, "operator")) {
      logAudit("rbac_denied", {
        username: caller.username,
        role: caller.role,
        method: "DELETE",
        path: c.req.path,
      }, { userId: caller.username, severity: "warn" });
      return c.json({ error: "Operator role required for this action" }, 403);
    }

    // `scope=account`: the caller expects its own account's root, and nothing is removed when the
    // root is the deployment's shared one (auth off, or no account to partition by). The E2E harness
    // always sends it. It checks that auth is on before it calls, but auth can be switched off in
    // between without a restart, and its token still verifies: the shared root's generated/ is the
    // operator's own work.
    const scope = c.req.query("scope");
    if (scope !== undefined && scope !== "account") return c.json({ error: "scope must be \"account\" when given" }, 400);

    const sharedRoot = getConfig().workspacePath;
    try {
      // Inside the try: an identity that carries no account id or principal kind has no root of its
      // own (AccountNotThreadedError), and is answered as such below rather than with a bare 500.
      const root = userWorkspaceRoot(sharedRoot);
      const zone = resolve(root, GENERATED_SUBDIR);
      const isSharedRoot = resolve(root) === resolve(sharedRoot);
      if (scope === "account" && isSharedRoot) {
        return c.json({ error: "Your workspace root is the deployment's shared root, not an account's own: nothing was removed" }, 409);
      }
      if (getConfig().auth?.enabled === true) {
        // ONLY AN ACCOUNT'S OWN ROOT under multi-user auth. A caller nobody partitions by resolves
        // to the shared root, whose generated/ holds every unattended run's work; and an account's
        // root that is itself a link leads into a root that is not the caller's.
        if (isSharedRoot) return c.json({ error: "No workspace root of your own to empty" }, 403);
        if ((await lstat(root).catch(() => null))?.isSymbolicLink()) return c.json({ error: "Path must stay within the workspace" }, 400);
      }
      const zoneStat = await lstat(zone).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      });
      if (!zoneStat) return c.json({ removed: 0 });
      // generated/ itself has to be a directory where it really is: a link in its place (a sandbox
      // can make one in its own root) is neither followed nor removed.
      if (!zoneStat.isDirectory() || staysInCallerZone(zone) === null) {
        return c.json({ error: `${GENERATED_SUBDIR}/ is not a directory of your workspace root` }, 400);
      }
      const tally: GeneratedTally = { removed: 0, failed: 0, firstError: "" };
      await emptyGeneratedDirectory(zone, root, tally);
      if (tally.failed > 0) {
        const entries = `${tally.failed} ${tally.failed === 1 ? "entry" : "entries"}`;
        return c.json({ error: `${entries} of ${GENERATED_SUBDIR}/ could not be removed (${tally.firstError})`, removed: tally.removed, failed: tally.failed }, 500);
      }
      return c.json({ removed: tally.removed });
    } catch (error) {
      if (error instanceof AccountNotThreadedError) return c.json({ error: `No workspace root of your own to empty: ${error.message}` }, 403);
      return workspaceErrorAnswer(c, error);
    }
  });

  /**
   * Removes everything in `dir`, a directory under the caller's generated/, depth first, counting
   * into `tally`; true when nothing in it stayed. NO LINK IS FOLLOWED: lstat tells a link (a junction
   * too) from a directory, so a link is removed as the name it is and its target stays. A file or a
   * link goes through removeContainedWorkspaceFile, which removes the name in the directory it really
   * is in, held to generated/ (on Linux in the open directory itself: a directory on the way swapped
   * for a link to agents/ meanwhile gets a refusal, not a deleted shard). A directory is listed only
   * while it really is under generated/, and removed with removeContainedWorkspaceDir, held there the
   * same way: removed by name after a check, an empty directory wherever a swapped link led was gone
   * (another account's generated/, a config zone's subdirectory). An entry that cannot be removed is
   * counted and the others are still removed; one already gone is not counted.
   */
  async function emptyGeneratedDirectory(dir: string, root: string, tally: GeneratedTally): Promise<boolean> {
    const failed = (error: unknown): false => {
      tally.failed += 1;
      if (!tally.firstError) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        tally.firstError = typeof code === "string" ? code : error instanceof Error ? error.message : String(error);
      }
      return false;
    };
    if (staysInCallerZone(dir) === null) return failed(new WorkspaceContainmentError());
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" || failed(error);
    }
    let complete = true;
    for (const name of names) {
      const path = join(dir, name);
      try {
        if ((await lstat(path)).isDirectory()) {
          // What stayed in it is counted there; the directory itself then stays too.
          if (!await emptyGeneratedDirectory(path, root, tally)) {
            complete = false;
            continue;
          }
          removeContainedWorkspaceDir(path, root);
        } else {
          removeContainedWorkspaceFile(path, root);
        }
        tally.removed += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") complete = failed(error);
      }
    }
    return complete;
  }

  app.get("/api/workspace/archive", async (c) => {
    const token = extractBearerToken(c.req.header("Authorization"));
    if (!token || !await verifyToken(token)) return c.json({ error: "Unauthorized" }, 401);

    const requestedPath = c.req.query("path")?.trim();
    if (!requestedPath) {
      return c.json({ error: "path query parameter is required" }, 400);
    }

    try {
      const { resolved, relativePath } = resolveWorkspaceTarget(requestedPath);
      // The archive leaves out every link INSIDE the directory (addWorkspacePathToZip), so the walk
      // starts at where the requested path really is: a requested path that is itself a link inside
      // its zone (generated/latest -> generated/v2) came back as an empty archive. That real path is
      // the one the containment check returns, taken again here: the resolver held the path to its
      // zone when it resolved it, and a link a sandbox swapped in after that sent a realpath of its
      // own, which nothing checked, and the walk with it, anywhere the gateway can read.
      const contained = staysInCallerZone(resolved);
      if (contained === null) return c.json({ error: "Path must stay within the workspace" }, 400);
      const walkRoot = contained.real;
      const fileStat = await stat(walkRoot);
      if (!fileStat.isFile() && !fileStat.isDirectory()) {
        return c.json({ error: "Requested workspace path must be a file or directory" }, 400);
      }

      // Pre-flight size/entry check for directories
      if (fileStat.isDirectory()) {
        const { totalBytes, entryCount } = await estimateDirectorySize(walkRoot);
        if (entryCount > WORKSPACE_ARCHIVE_MAX_ENTRIES) {
          return c.json({ error: `Directory has too many entries (${entryCount}). Maximum is ${WORKSPACE_ARCHIVE_MAX_ENTRIES}.` }, 413);
        }
        if (totalBytes > WORKSPACE_ARCHIVE_MAX_BYTES) {
          return c.json({ error: `Directory too large (${Math.round(totalBytes / 1024 / 1024)} MB). Maximum is ${WORKSPACE_ARCHIVE_MAX_BYTES / 1024 / 1024} MB.` }, 413);
        }
      } else if (fileStat.size > WORKSPACE_ARCHIVE_MAX_BYTES) {
        return c.json({ error: `File too large (${Math.round(fileStat.size / 1024 / 1024)} MB). Maximum is ${WORKSPACE_ARCHIVE_MAX_BYTES / 1024 / 1024} MB.` }, 413);
      }

      const archiveBaseName = basename(resolved) || "workspace";
      const archiveBytes = await buildWorkspaceArchiveBuffer(walkRoot, archiveBaseName);
      const archiveName = `${archiveBaseName}.zip`;
      const responseBytes = new Uint8Array(archiveBytes);

      return c.body(responseBytes, 200, {
        "Content-Type": "application/zip",
        "Content-Disposition": buildContentDisposition(archiveName, "attachment"),
        "X-Workspace-Path": relativePath,
      });
    } catch (error) {
      return workspaceErrorAnswer(c, error);
    }
  });

  // ── Workspace static preview server ──────────────────────────────────────
  // GET /api/workspace/preview?root=<dir>&file=<rel>&token=<jwt>
  //
  // Serves any file within a workspace directory as a proper static response.
  // Designed for iframe use: the token travels as a query parameter because
  // browsers cannot set Authorization headers on iframe src attributes.
  // `root` is the workspace-relative directory that forms the document root.
  // `file` is the file path relative to that root (defaults to index.html).
  // Only files strictly inside the root are served (path-traversal blocked).
  //
  // This enables multi-file web projects (HTML + CSS + JS + assets) to load
  // with all relative imports resolved correctly, including fonts and images.
  app.get("/api/workspace/preview", async (c) => {
    const queryToken = c.req.query("token")?.trim();
    // THE /api/* MIDDLEWARE NEVER SAW THIS CALLER. It reads the Authorization header, and an
    // iframe cannot set one — which is exactly why the token rides in the query string here.
    // So the identity is established from the token itself (bareTokenCaller); without it every
    // per-user path this route resolves resolves as nobody's, and the caller would be served
    // a 404 for their own artifact.
    const previewCaller = await bareTokenCaller(queryToken);
    if (!previewCaller) {
      return c.text("Unauthorized", 401);
    }
    const previewIdentity = previewCaller.identity;

    const root = c.req.query("root")?.trim();
    const file = c.req.query("file")?.trim() || "index.html";

    if (!root) return c.text("root query parameter is required", 400);

    // Validate that both root and file stay within the workspace
    let rootResolved: string;
    let fileResolved: string;
    try {
      const rootTarget = runWithRequestContext({ identity: previewIdentity }, () => resolveWorkspaceTarget(root));
      rootResolved = rootTarget.resolved;

      // Resolve the requested file within the root (not the workspace) to
      // block path traversal attempts like `../../etc/passwd`.
      const candidate = resolve(rootResolved, file.replace(/^\/+/, ""));
      if (!candidate.startsWith(rootResolved + sep) && candidate !== rootResolved) {
        return c.text("File path escapes root directory", 400);
      }
      if (!runWithRequestContext({ identity: previewIdentity }, () => staysInCallerRoot(candidate))) {
        return c.text("Path escapes workspace boundary", 400);
      }
      fileResolved = candidate;
    } catch {
      return c.text("Path escapes workspace boundary", 400);
    }

    const fileStat = await stat(fileResolved).catch(() => null);
    if (!fileStat?.isFile()) {
      return c.text("File not found", 404);
    }
    if (fileStat.size > WORKSPACE_FILE_MAX_BYTES) {
      return c.text("File too large", 413);
    }

    const bytes = await readFile(fileResolved);
    const filename = basename(fileResolved);
    return c.body(bytes, 200, {
      "Content-Type": guessWorkspaceContentType(filename),
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": WORKSPACE_PREVIEW_CSP,
    });
  });

  // Path-based static site preview for multi-page websites. Unlike the
  // query-param form above (?root=&file=), the artifact directory is served
  // under a PATH prefix, so RELATIVE urls inside the HTML — <link href="theme.css">,
  // <a href="bom.html">, images — resolve against the document URL instead of
  // collapsing to /api/workspace/<file> and 404-ing (which left multi-page sites
  // unstyled with dead inter-page links). The directory is base64url-encoded into
  // one path segment; the token rides in ?token= on the first navigation and is
  // mirrored into a path-scoped cookie so the browser's own relative sub-resource
  // requests authenticate (mirrors the /api/app/:id/* live-app proxy).
  const SITE_PREVIEW_PREFIX = "/api/workspace/site/";
  app.get("/api/workspace/site/:enc", (c) => {
    const enc = c.req.param("enc");
    const tok = c.req.query("token");
    return c.redirect(`${SITE_PREVIEW_PREFIX}${enc}/index.html${tok ? `?token=${encodeURIComponent(tok)}` : ""}`);
  });
  app.get("/api/workspace/site/:enc/*", async (c) => {
    const enc = c.req.param("enc");
    const queryToken = c.req.query("token")?.trim();
    const cookieToken = /(?:^|;\s*)sai_site_token=([^;]+)/.exec(c.req.header("Cookie") ?? "")?.[1];
    const token = queryToken || (cookieToken ? decodeURIComponent(cookieToken) : undefined) || extractBearerToken(c.req.header("Authorization"));
    // Same reason as the preview route above: a browser fetching a page's own stylesheet sends
    // the cookie, not an Authorization header, so the caller has to be read off the token.
    const siteCaller = await bareTokenCaller(token);
    if (!siteCaller) return c.text("Unauthorized", 401);
    const siteIdentity = siteCaller.identity;

    let root: string;
    try {
      root = Buffer.from(enc, "base64url").toString("utf8");
    } catch {
      return c.text("Invalid site root", 400);
    }
    if (!root) return c.text("Invalid site root", 400);

    const dirPrefix = `${SITE_PREVIEW_PREFIX}${enc}/`;
    const rawRel = c.req.path.startsWith(dirPrefix) ? c.req.path.slice(dirPrefix.length) : "";
    let rel: string;
    try {
      rel = decodeURIComponent(rawRel);
    } catch {
      rel = rawRel;
    }
    const file = rel.trim() || "index.html";

    let fileResolved: string;
    try {
      const rootTarget = runWithRequestContext({ identity: siteIdentity }, () => resolveWorkspaceTarget(root));
      const candidate = resolve(rootTarget.resolved, file.replace(/^\/+/, ""));
      if (!candidate.startsWith(rootTarget.resolved + sep) && candidate !== rootTarget.resolved) {
        return c.text("File path escapes root directory", 400);
      }
      if (!runWithRequestContext({ identity: siteIdentity }, () => staysInCallerRoot(candidate))) {
        return c.text("Path escapes workspace boundary", 400);
      }
      fileResolved = candidate;
    } catch {
      return c.text("Path escapes workspace boundary", 400);
    }

    const fileStat = await stat(fileResolved).catch(() => null);
    if (!fileStat?.isFile()) return c.text("File not found", 404);
    if (fileStat.size > WORKSPACE_FILE_MAX_BYTES) return c.text("File too large", 413);

    const bytes = await readFile(fileResolved);
    const headers: Record<string, string> = {
      "Content-Type": guessWorkspaceContentType(basename(fileResolved)),
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": WORKSPACE_PREVIEW_CSP,
    };
    // Set the path-scoped cookie only on the token-bearing first navigation so the
    // iframe's subsequent relative requests (CSS, sub-pages, images) authenticate.
    if (queryToken) {
      headers["Set-Cookie"] = `sai_site_token=${encodeURIComponent(queryToken)}; Path=${dirPrefix}; HttpOnly; SameSite=Lax`;
    }
    return c.body(bytes, 200, headers);
  });

  // ── Live app reverse proxy ────────────────────────────────────────────────
  // /api/app/:id/*  — forwards authenticated requests to a serve_app container
  // (running by name on the gateway's docker network). The first navigation
  // carries ?token=<jwt>, which we mirror into a path-scoped cookie so the app's
  // relative sub-resource requests authenticate too; HTML responses get a <base>
  // so those relative URLs resolve under the /api/app/<id>/ subpath.
  const APP_PROXY_HOP_BY_HOP = new Set(["host", "connection", "cookie", "content-length", "transfer-encoding", "keep-alive", "upgrade"]);
  app.all("/api/app/:id", (c) => {
    const id = c.req.param("id");
    const tok = c.req.query("token");
    return c.redirect(`/api/app/${id}/${tok ? `?token=${encodeURIComponent(tok)}` : ""}`);
  });
  app.all("/api/app/:id/*", async (c) => {
    const id = c.req.param("id");
    const queryToken = c.req.query("token")?.trim();
    const cookieToken = /(?:^|;\s*)sai_app_token=([^;]+)/.exec(c.req.header("Cookie") ?? "")?.[1];
    const token = queryToken || (cookieToken ? decodeURIComponent(cookieToken) : undefined) || extractBearerToken(c.req.header("Authorization"));
    if (!await bareTokenCaller(token)) return c.text("Unauthorized", 401);

    const served = getServedApp(id);
    if (!served) return c.text(`No running app '${id}'.`, 404);
    if (served.status !== "running") return c.text(`App '${id}' is ${served.status}.`, 503);

    const prefix = `/api/app/${id}/`;
    const rest = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : "";
    const url = new URL(c.req.url);
    url.searchParams.delete("token");
    const qs = url.searchParams.toString();
    const target = `http://${served.containerName}:${served.internalPort}/${rest}${qs ? `?${qs}` : ""}`;

    const fwdHeaders = new Headers();
    for (const [k, v] of Object.entries(c.req.header())) {
      if (!APP_PROXY_HOP_BY_HOP.has(k.toLowerCase())) fwdHeaders.set(k, v);
    }
    const method = c.req.method;
    const body = method === "GET" || method === "HEAD" ? undefined : await c.req.arrayBuffer();

    let upstream: Response;
    try {
      upstream = await fetch(target, { method, headers: fwdHeaders, body, redirect: "manual" });
    } catch (err) {
      logUnexpectedError(c, err, 502);
      return c.text(`App '${id}' is not reachable.`, 502);
    }

    const respHeaders = new Headers(upstream.headers);
    respHeaders.delete("content-encoding"); // fetch already decoded the body
    respHeaders.delete("content-length");
    respHeaders.delete("content-security-policy");
    if (queryToken) {
      respHeaders.append("Set-Cookie", `sai_app_token=${encodeURIComponent(queryToken)}; Path=${prefix}; HttpOnly; SameSite=Lax`);
    }

    const contentType = upstream.headers.get("content-type") ?? "";
    if (/text\/html/i.test(contentType)) {
      const html = injectBaseHref(await upstream.text(), prefix);
      return new Response(html, { status: upstream.status, headers: respHeaders });
    }
    return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: respHeaders });
  });
}
