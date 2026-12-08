/**
 * THE FILES A SANDBOXED RUN WROTE ARE ITS ARTIFACTS.
 *
 * A specialist that builds a deliverable with a script (a CSV, an SVG or HTML chart, or a .docx whose
 * zip and XML it assembles itself: the sandbox has plain python3 and node) wrote the file into the
 * workspace, but nothing reported it. Artifacts come only from a tool result's
 * metadata, and shell_exec / run_script said only what the program printed. So the user got no
 * download, nothing validated the file, and a reply saying "the document is ready" read as a claim
 * nothing backed.
 *
 * Here a run's tool takes a snapshot of the files its sandbox can write, before and after. A file
 * that is new or changed, of a format a person would open (a document, a table, an image, audio,
 * video, an archive, a 3D model), becomes an artifact of the result, shaped as write_file shapes
 * one. That is the same path any written file takes to the chat, to artifact verification and up
 * through a delegation. Hidden and tool-internal directories, links and protected files are not
 * looked at. The walk is bounded: when the workspace is larger than that bound, nothing is
 * reported, as before. A file another turn of the same account writes while the run is going is
 * counted as the run's: it is the account's file either way.
 */
import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { artifactFilename, inferArtifactContentType, inferArtifactPreviewMode, isSensitiveWorkspacePath } from "./filesystem.js";
import { PROTECTED_WORKSPACE_ZONES } from "./workspace-mount.js";

/** Formats a person opens. Code, logs and intermediate data (.py, .log, .json, .txt) are left out:
 *  a script writes those for itself, and write_file reports the ones written as deliverables. */
const DELIVERABLE_EXTENSIONS = new Set([
  ".docx", ".doc", ".odt", ".rtf", ".pdf", ".epub",
  ".pptx", ".ppt", ".odp",
  ".xlsx", ".xls", ".ods", ".csv", ".tsv",
  ".html", ".htm", ".md", ".svg", ".mmd",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff",
  ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".mp4", ".webm", ".mov",
  ".zip", ".glb", ".gltf", ".stl", ".3mf", ".obj",
  ".ics", ".vcf",
]);

/** Directories a run fills for itself: packages, caches, virtual environments. */
const SKIPPED_DIRECTORIES = new Set(["node_modules", "__pycache__", "site-packages", "venv"]);

/** Entries walked per snapshot; past this the snapshot is incomplete and reports nothing. */
export const SNAPSHOT_MAX_ENTRIES = 20_000;
const SNAPSHOT_MAX_DEPTH = 12;
/** Files reported per run; the result names how many more there were. */
export const PRODUCED_FILES_MAX = 8;

export interface SandboxFileSnapshot {
  /** Workspace-relative path (forward slashes) -> what identifies this version of the file. */
  files: Map<string, string>;
  /** False when the walk hit its bound: then no difference is trustworthy. */
  complete: boolean;
}

/**
 * The directories, relative to the workspace, a sandbox of this scope can write. A full-scope run
 * gets only the zones it maintains (workspace-mount.ts fullScopeZoneMounts; tools/ is read-only); any
 * other run gets the caller's own root, where `users/` (every account's root, under a shared root)
 * is never bound.
 */
function writableRoots(workspaceScope: string | undefined): string[] {
  if (workspaceScope === "full") return [...PROTECTED_WORKSPACE_ZONES.filter((zone) => zone !== "tools"), "generated"];
  return [""];
}

/**
 * The deliverable files a sandbox of this scope can write, with what identifies each version. The
 * directory entries name their own type, so only the deliverables are stat'ed; the walk awaits,
 * so a large workspace does not hold the gateway's other turns up.
 */
export async function snapshotSandboxWritableFiles(workspacePath: string, workspaceScope?: string, maxEntries = SNAPSHOT_MAX_ENTRIES): Promise<SandboxFileSnapshot> {
  const files = new Map<string, string>();
  let entries = 0;
  const walk = async (relativeDir: string, depth: number): Promise<boolean> => {
    let dirents: Dirent[];
    try {
      dirents = await readdir(join(workspacePath, relativeDir), { withFileTypes: true });
    } catch {
      return true; // a zone that is not there has nothing to report
    }
    for (const dirent of dirents) {
      if (++entries > maxEntries) return false;
      const name = dirent.name;
      // A Dirent names the entry's own type, so a link (a junction too) is neither a file nor a
      // directory below; skipped by name as well, so the walk never depends on that.
      if (name.startsWith(".") || dirent.isSymbolicLink()) continue;
      const relative = relativeDir ? `${relativeDir}/${name}` : name;
      if (dirent.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(name.toLowerCase())) continue;
        if (relativeDir === "" && name === "users") continue;
        if (depth >= SNAPSHOT_MAX_DEPTH) continue;
        if (!(await walk(relative, depth + 1))) return false;
      } else if (dirent.isFile() && DELIVERABLE_EXTENSIONS.has(extname(name).toLowerCase())) {
        try {
          const stat = await lstat(join(workspacePath, relative));
          files.set(relative, `${stat.size}:${stat.mtimeMs}`);
        } catch {
          // gone between the listing and the stat
        }
      }
    }
    return true;
  };
  for (const root of writableRoots(workspaceScope)) {
    if (!(await walk(root, 0))) return { files, complete: false };
  }
  return { files, complete: true };
}

/** The files new or changed between two snapshots, in path order; none when either is incomplete. */
export function filesProducedBetween(before: SandboxFileSnapshot, after: SandboxFileSnapshot): string[] {
  if (!before.complete || !after.complete) return [];
  return [...after.files]
    .filter(([path, version]) => before.files.get(path) !== version && !isSensitiveWorkspacePath(path))
    .map(([path]) => path)
    .sort();
}

const formatSize = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/**
 * The produced files as artifact metadata (write_file's shape) and the line that tells the model
 * which files the run wrote. Null when it wrote none.
 */
export async function producedFileArtifacts(
  workspacePath: string,
  produced: readonly string[],
  sourceTool: string,
): Promise<{ artifacts: Array<Record<string, unknown>>; note: string } | null> {
  if (produced.length === 0) return null;
  const artifacts: Array<Record<string, unknown>> = [];
  for (const path of produced.slice(0, PRODUCED_FILES_MAX)) {
    let size: number;
    try {
      size = (await lstat(join(workspacePath, path))).size;
    } catch {
      continue; // gone again since the snapshot
    }
    const contentType = inferArtifactContentType(path);
    artifacts.push({
      artifactKind: "workspace_file",
      path,
      outputPath: path,
      filename: artifactFilename(path, workspacePath),
      contentType,
      previewMode: inferArtifactPreviewMode(contentType),
      isDirectory: false,
      size,
      sourceTool,
    });
  }
  if (artifacts.length === 0) return null;
  const listed = artifacts.map((artifact) => `${String(artifact["outputPath"])} (${formatSize(Number(artifact["size"]))})`).join(", ");
  const more = produced.length > PRODUCED_FILES_MAX ? ` and ${produced.length - PRODUCED_FILES_MAX} more` : "";
  return { artifacts, note: `Files this run wrote, now the user's artifacts: ${listed}${more}.` };
}

/** The deliverables a successful run wrote since `before`: its artifacts and the model's line. */
export async function producedSince(
  before: SandboxFileSnapshot,
  workspacePath: string,
  workspaceScope: string | undefined,
  sourceTool: string,
): Promise<{ artifacts: Array<Record<string, unknown>>; note: string } | null> {
  const after = await snapshotSandboxWritableFiles(workspacePath, workspaceScope);
  return producedFileArtifacts(workspacePath, filesProducedBetween(before, after), sourceTool);
}
